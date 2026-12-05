// Checks a Tauri update signature (minisign, Ed25519), the same check the Tauri app itself does
// before installing an update. Used before running a downloaded Tauri installer.
//
// pubkeyB64: plugins.updater.pubkey from ti_grand_admin_tauri/src-tauri/tauri.conf.json
// signatureB64: the "signature" field of latest.json (the installer's .sig file)
const crypto = require("crypto");
const { blake2b512 } = require("./blake2b"); // Electron's crypto has no BLAKE2b

const SPKI_ED25519 = Buffer.from("302a300506032b6570032100", "hex");

function lines(b64) {
  return Buffer.from(b64.trim(), "base64").toString("utf8").split(/\r?\n/).filter(Boolean);
}

function verify(fileBytes, signatureB64, pubkeyB64) {
  const pub = Buffer.from(lines(pubkeyB64)[1], "base64"); // "Ed" + key id (8) + key (32)
  if (pub.length !== 42 || pub.toString("latin1", 0, 2) !== "Ed") throw new Error("Bad public key");
  const key = crypto.createPublicKey({ key: Buffer.concat([SPKI_ED25519, pub.subarray(10)]), format: "der", type: "spki" });

  const [, sigLine, trustedLine, globalLine] = lines(signatureB64);
  const sig = Buffer.from(sigLine, "base64"); // algorithm (2) + key id (8) + signature (64)
  if (sig.length !== 74) throw new Error("Bad signature");
  const algorithm = sig.toString("latin1", 0, 2);
  if (!sig.subarray(2, 10).equals(pub.subarray(2, 10))) throw new Error("Signed with a different key");

  // "ED": the file's BLAKE2b-512 hash is signed (what Tauri uses); "Ed": the file itself
  const message =
    algorithm === "ED" ? blake2b512(fileBytes) : algorithm === "Ed" ? fileBytes : null;
  if (!message) throw new Error(`Unknown signature algorithm ${algorithm}`);
  if (!crypto.verify(null, message, key, sig.subarray(10))) throw new Error("Signature does not match the file");

  // The trusted comment is signed too, so it cannot be swapped
  const trusted = trustedLine.replace(/^trusted comment: /, "");
  const global = Buffer.from(globalLine, "base64");
  if (!crypto.verify(null, Buffer.concat([sig.subarray(10), Buffer.from(trusted, "utf8")]), key, global)) {
    throw new Error("Trusted comment signature does not match");
  }
  return true;
}

module.exports = { verify };

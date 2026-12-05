# Grand admin: from the website to the app

Until now this Electron app (Promo-Media) opened `http://<domain>/admin` from each shop's website.
The admin screens now ship inside the apps instead, and the website no longer has them.

| Where | What changed |
|---|---|
| `ti_grand_admin_tauri` (new) | The grand admin as a Tauri app. Also builds the screens this Electron app ships. |
| `ti_admin_exe` 1.6.0 | Shows the shipped screens (`admin-ui/`, `local-admin.js`, `preload-local.js`) instead of `<domain>/admin`. |
| `ti_grand_backend` | `GET /api/broadcast-config` also returns `pusher_ws_host`, `pusher_ws_port`, `pusher_force_tls` (public values only). Admin login fixes taken from the etake backend (commits c8a30274, be861f05, d851be39): a dashboard token alone now signs that admin in for the request (the app keeps working after the 16 h session ends); every `admin/...` route, the invoice routes and `api/admin/*` need a signed-in admin; an admin only reaches their own stores; orders are filtered by all of the admin's stores; the store picked on the menu screens is honoured. The new-order event also carries `location_id` and `location_name`. |
| `ti_grand_ui` | `/admin` pages removed. Any `/admin/...` address is a 404 (status 404, CMS colours); inside an old app the 404 is covered by an update screen that starts that app's updater (`components/old-app-updater.tsx`). Unknown addresses under `/el` and `/en` show a 404 inside the shop layout. `/api/admin/*` is kept for now. |

Every PC is set up with the shop's **backend link** once (e.g. `https://dennis.promomedia.tech`);
the Pusher values come from that backend. A PC that already had this app gets its old website
address offered as a starting point (`dennis.gr` → `https://dennis.promomedia.tech`), to be checked.

## Order of release
1. **Backend**: deploy `ti_grand_backend` to every shop (adds the websocket host to `/api/broadcast-config`).
   Not strictly needed for setup (without it the setup screen asks for the host once), but it is needed for the
   app to keep working past 16 hours without signing in again. Safe for stores still on 1.5: a request that
   worked before (valid session or token) still works; requests without a login now get 401 instead of an error.
   The admin screens send the store ids returned at login, so the new store check only refuses ids the admin
   does not own. One difference: a non-super admin with no stores assigned now sees no orders instead of all.
2. **Electron 1.6.0**: `npm run publish` here (it builds `../ti_grand_admin_tauri` and copies it into `admin-ui/`).
   Stores update on their own (at start and every 4 hours; installed when the app closes).
   After the update the app asks for the backend link once.
3. **Website**: deploy `ti_grand_ui` without `/admin` **only after 1.6.0 is published**. A store still on 1.5
   that opens `/admin` then gets the update started for it; before 1.6.0 exists it would only see
   "the update did not complete".
4. **Later**, once no PC runs 1.5 or older: delete `app/api/admin/*` and `app/api/auth/admin` from
   `ti_grand_ui` (1.5 still calls `/api/admin/toggle-schedule` on the website when it quits).
5. **Move stores to the Tauri app** when it has been tried on a few PCs (see below).

## Moving Electron PCs to the Tauri app (`move-to-tauri.js`)
Electron 1.6+ checks, at every start and before opening any window, the newest Tauri release
(`latest.json` in `promomedia2025/ti-grand-tauri-exe-public`). Only if that release has
`"electron_migrate": true` it:
1. downloads the Tauri installer and checks its signature with the Tauri app's update key
   (copied into `admin-ui/handover.json` by `npm run admin-ui`; no key there = never moves),
2. installs it silently for the Windows user (no admin rights),
3. copies the backend link (`server.json`), so the Tauri app opens at sign-in,
4. writes `"movedToTauri"` in `%APPDATA%\Promo-Media\app-config.json`, opens the Tauri app and quits.

Any failure (no network, bad signature, installer error): nothing is changed, Electron opens as usual and
tries again at the next start. After a move, opening Electron just opens the Tauri app (not a second copy).
Staff sign in once in the Tauri app ("remember me" is stored separately).

- Publish Tauri releases **without** the flag first and install them by hand on a few PCs.
- When happy: `MIGRATE_ELECTRON=1 npm run release` in `ti_grand_admin_tauri`. Later releases keep the flag;
  `MIGRATE_ELECTRON=0` stops further moves (PCs already moved stay on Tauri).
- Keep one PC on Electron: `"stayOnElectron": true` in its `app-config.json` (also undoes the hand-over
  for a moved PC; Electron then opens as before).
- Electron must be built after the Tauri key exists (`npm run updater:key` there), else the move is off.

## Going back on one PC
Add `"ui": "remote"` to `%APPDATA%\Promo-Media\app-config.json`: 1.6 then opens `<domain>/admin` as before
(only useful while the website still has `/admin`).

## Test runs on a developer PC
`PROMO_USER_DATA=<empty folder> npm start` keeps settings, login and cookies out of the real profile.

## Checked (December 2026, on a developer PC, not on a store PC)
- Electron 1.6 and the Tauri app, same build: setup suggests the backend from the old domain; a website address
  instead of a backend is refused with a message; the Pusher key is read from the backend; the login screen loads
  with the shop's branding through the app's own HTTP bridge.
- Both shells: printer list, ESC/POS to the virtual printer (bytes checked), saved-secret round trip, requests to
  other sites blocked, ringtone play/stop, window focus, the web project's `/api` handlers running in the app.
- Electron: closing the window runs the bundle's close step and the app exits (2 s); `"ui": "remote"` still opens
  `<domain>/admin` with the old bridge.
- Website build: `/admin`, `/admin/login`, `/admin/...` return the 404 page; an old Electron opening `/admin` gets the update screen over it (checked in Electron with `"ui": "remote"`). `/el/<unknown>` shows the 404 inside the shop layout.

- Move to Tauri (unpackaged Electron, test key, local test release with the flag): download, signature check,
  silent install, backend link copied, Tauri opens at sign-in with the shop's branding, Electron exits (3 s);
  a second Electron start opens no second copy; a wrong signature is refused and Electron opens as usual.
- Tauri self-update (test key, local release): found, downloaded, verified; installs on close without reopening;
  "Επανεκκίνηση τώρα" installs and reopens.

## Not checked yet (needs a store login and printer)
- Signing in, live orders over Pusher, accepting/printing an order, closing stores on quit with real locations.
- A packaged 1.5 → 1.6 update over GitHub.

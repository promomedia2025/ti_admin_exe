param(
    [Parameter(Mandatory = $true)][string]$FilePath,
    [string]$PrinterName = ""
)

$ErrorActionPreference = "Stop"

if (-not (Test-Path -LiteralPath $FilePath)) {
    throw "Receipt file not found: $FilePath"
}

if ([string]::IsNullOrWhiteSpace($PrinterName)) {
    $PrinterName = Get-CimInstance -ClassName Win32_Printer -Filter "Default=True" |
        Select-Object -First 1 -ExpandProperty Name
}

if ([string]::IsNullOrWhiteSpace($PrinterName)) {
    throw "No printer selected and no default printer is set"
}

Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;

public class EscPosRawPrinter {
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    public class DocInfo {
        [MarshalAs(UnmanagedType.LPWStr)] public string pDocName;
        [MarshalAs(UnmanagedType.LPWStr)] public string pOutputFile;
        [MarshalAs(UnmanagedType.LPWStr)] public string pDataType;
    }

    [DllImport("winspool.drv", EntryPoint = "OpenPrinterW", SetLastError = true, CharSet = CharSet.Unicode)]
    public static extern bool OpenPrinter(string pPrinterName, out IntPtr phPrinter, IntPtr pDefault);

    [DllImport("winspool.drv", SetLastError = true)]
    public static extern bool ClosePrinter(IntPtr hPrinter);

    [DllImport("winspool.drv", EntryPoint = "StartDocPrinterW", SetLastError = true, CharSet = CharSet.Unicode)]
    public static extern bool StartDocPrinter(IntPtr hPrinter, int level, [In] DocInfo docInfo);

    [DllImport("winspool.drv", SetLastError = true)]
    public static extern bool EndDocPrinter(IntPtr hPrinter);

    [DllImport("winspool.drv", SetLastError = true)]
    public static extern bool StartPagePrinter(IntPtr hPrinter);

    [DllImport("winspool.drv", SetLastError = true)]
    public static extern bool EndPagePrinter(IntPtr hPrinter);

    [DllImport("winspool.drv", SetLastError = true)]
    public static extern bool WritePrinter(IntPtr hPrinter, IntPtr pBytes, int count, out int written);
}
"@

$bytes = [System.IO.File]::ReadAllBytes($FilePath)
if ($bytes.Length -eq 0) {
    throw "Receipt file is empty"
}

$printerHandle = [IntPtr]::Zero
$opened = [EscPosRawPrinter]::OpenPrinter($PrinterName, [ref]$printerHandle, [IntPtr]::Zero)
if (-not $opened -or $printerHandle -eq [IntPtr]::Zero) {
    throw ("OpenPrinter failed for '{0}' (Win32 {1})" -f $PrinterName, [Runtime.InteropServices.Marshal]::GetLastWin32Error())
}

try {
    $doc = New-Object EscPosRawPrinter+DocInfo
    $doc.pDocName = "ESC/POS receipt"
    $doc.pOutputFile = $null
    $doc.pDataType = "RAW"

    if (-not [EscPosRawPrinter]::StartDocPrinter($printerHandle, 1, $doc)) {
        throw ("StartDocPrinter failed (Win32 {0}). The printer queue must accept RAW jobs." -f [Runtime.InteropServices.Marshal]::GetLastWin32Error())
    }

    try {
        if (-not [EscPosRawPrinter]::StartPagePrinter($printerHandle)) {
            throw ("StartPagePrinter failed (Win32 {0})" -f [Runtime.InteropServices.Marshal]::GetLastWin32Error())
        }

        $unmanaged = [Runtime.InteropServices.Marshal]::AllocHGlobal($bytes.Length)
        try {
            [Runtime.InteropServices.Marshal]::Copy($bytes, 0, $unmanaged, $bytes.Length)
            $written = 0
            $ok = [EscPosRawPrinter]::WritePrinter($printerHandle, $unmanaged, $bytes.Length, [ref]$written)
            if (-not $ok) {
                throw ("WritePrinter failed (Win32 {0})" -f [Runtime.InteropServices.Marshal]::GetLastWin32Error())
            }
            if ($written -ne $bytes.Length) {
                throw "Printer accepted $written of $($bytes.Length) bytes"
            }
        }
        finally {
            [Runtime.InteropServices.Marshal]::FreeHGlobal($unmanaged)
        }

        [EscPosRawPrinter]::EndPagePrinter($printerHandle) | Out-Null
    }
    finally {
        [EscPosRawPrinter]::EndDocPrinter($printerHandle) | Out-Null
    }
}
finally {
    [EscPosRawPrinter]::ClosePrinter($printerHandle) | Out-Null
}

Write-Output "OK"

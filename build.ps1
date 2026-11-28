[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression.FileSystem

$source = Join-Path $PSScriptRoot 'extension'
$license = Join-Path $PSScriptRoot 'LICENSE'
$version = (Get-Content -LiteralPath (Join-Path $source 'manifest.json') -Raw | ConvertFrom-Json).version
$outputDir = Join-Path $PSScriptRoot 'dist'
$output = Join-Path $outputDir "thunderpin-$version.xpi"
$null = New-Item -ItemType Directory -Force -Path $outputDir

$stream = [IO.File]::Open($output, [IO.FileMode]::Create)
try {
    $archive = [IO.Compression.ZipArchive]::new($stream, [IO.Compression.ZipArchiveMode]::Create, $true)
    try {
        $files = [string[]]@(Get-ChildItem -LiteralPath $source -Recurse -File | ForEach-Object { $_.FullName })
        [Array]::Sort($files, [StringComparer]::Ordinal)
        foreach ($file in @($license) + $files) {
            $relativePath = if ($file -eq $license) {
                'LICENSE'
            } else {
                $file.Substring($source.Length + 1).Replace('\', '/')
            }
            $entry = $archive.CreateEntry($relativePath, [IO.Compression.CompressionLevel]::Optimal)
            $entry.LastWriteTime = [DateTimeOffset]::new(2000, 1, 1, 0, 0, 0, [TimeSpan]::Zero)
            $entryStream = $entry.Open()
            try {
                $inputStream = [IO.File]::OpenRead($file)
                try {
                    $inputStream.CopyTo($entryStream)
                } finally {
                    $inputStream.Dispose()
                }
            } finally {
                $entryStream.Dispose()
            }
        }
    } finally {
        $archive.Dispose()
    }
} finally {
    $stream.Dispose()
}

Write-Output $output

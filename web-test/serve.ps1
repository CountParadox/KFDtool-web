# Minimal static file server for local development: http://localhost:8123/web/
param([int]$Port = 8123)
$root = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$types = @{ '.html' = 'text/html; charset=utf-8'; '.mjs' = 'text/javascript; charset=utf-8'; '.js' = 'text/javascript; charset=utf-8'; '.css' = 'text/css; charset=utf-8'; '.json' = 'application/json'; '.svg' = 'image/svg+xml'; '.webmanifest' = 'application/manifest+json' }
$http = New-Object Net.HttpListener
$http.Prefixes.Add("http://localhost:$Port/")
$http.Start()
Write-Host "Serving on http://localhost:$Port/web/"
while ($http.IsListening) {
  $c = $http.GetContext()
  try {
    if ($c.Request.HttpMethod -eq "POST" -and $c.Request.Url.AbsolutePath -eq "/web-test/check-saved" -and $c.Request.Headers["Origin"] -eq "http://localhost:$Port") {
      $body = (New-Object IO.StreamReader($c.Request.InputStream)).ReadToEnd()
      $answer = $body | powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot "check-saved.ps1")
      $bytes = [Text.Encoding]::ASCII.GetBytes("$answer")
      $c.Response.OutputStream.Write($bytes, 0, $bytes.Length)
      continue
    }
    $rel = [Uri]::UnescapeDataString($c.Request.Url.AbsolutePath).TrimStart('/')
    if ($rel -eq '' -or $rel.EndsWith('/')) { $rel += 'index.html' }
    $path = [IO.Path]::GetFullPath((Join-Path $root $rel))
    $allowed = $path.StartsWith((Join-Path $root 'web\')) -or $path.StartsWith((Join-Path $root 'web-source\')) -or $path.StartsWith((Join-Path $root 'web-test\'))
    if ($allowed -and (Test-Path -LiteralPath $path -PathType Leaf)) {
      $bytes = [IO.File]::ReadAllBytes($path)
      $type = $types[[IO.Path]::GetExtension($path)]
      if ($type) { $c.Response.ContentType = $type }
      $c.Response.Headers.Add('Cache-Control', 'no-store')
      $c.Response.OutputStream.Write($bytes, 0, $bytes.Length)
    } else { $c.Response.StatusCode = 404 }
  } catch { Write-Host $_ } finally { $c.Response.Close() }
}

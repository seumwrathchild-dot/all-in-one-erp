param(
  [int]$MaxItems = 250
)

$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

try {
  $ol = [Runtime.InteropServices.Marshal]::GetActiveObject("Outlook.Application")
} catch {
  $err = @{ ok = $false; error = "Outlook Classic is not running on this PC." } | ConvertTo-Json -Compress
  [Console]::Out.Write($err)
  exit 0
}

try {
  $ns = $ol.GetNamespace("MAPI")
  $account = ""
  try {
    $accts = @($ns.Accounts | ForEach-Object { $_.SmtpAddress } | Where-Object { $_ })
    if ($accts.Count -gt 0) { $account = $accts[0] }
  } catch {}

  $inbox = $ns.GetDefaultFolder(6)
  $items = $inbox.Items
  $items.Sort("[ReceivedTime]", $true)

  $out = New-Object System.Collections.Generic.List[object]
  $item = $items.GetFirst()
  $scanned = 0

  while ($null -ne $item -and $scanned -lt $MaxItems) {
    $scanned++
    try {
      # Class 43 = olMail
      if ($item.Class -eq 43) {
        $smtp = [string]$item.SenderEmailAddress
        if ($item.SenderEmailType -eq "EX") {
          try {
            $exUser = $item.Sender.GetExchangeUser()
            if ($null -ne $exUser -and $exUser.PrimarySmtpAddress) {
              $smtp = [string]$exUser.PrimarySmtpAddress
            }
          } catch {}
        }

        $bodyText = ""
        try {
          $rawBody = [string]$item.Body
          if ($rawBody) {
            $bodyText = ($rawBody -replace "\s+", " ").Trim()
            if ($bodyText.Length -gt 240) { $bodyText = $bodyText.Substring(0, 240) }
          }
        } catch {}

        $dt = $item.ReceivedTime
        $epoch = [DateTimeOffset]::new($dt.ToUniversalTime()).ToUnixTimeSeconds()

        $out.Add([pscustomobject]@{
          entryId     = [string]$item.EntryID
          senderName  = [string]$item.SenderName
          senderEmail = $smtp.Trim()
          to          = [string]$item.To
          subject     = [string]$item.Subject
          snippet     = $bodyText
          unread      = [bool]$item.UnRead
          receivedAt  = $dt.ToString("o")
          ts          = $epoch
        }) | Out-Null
      }
    } catch {}
    $item = $items.GetNext()
  }

  $payload = [pscustomobject]@{
    ok           = $true
    account      = $account
    syncedAt     = (Get-Date).ToUniversalTime().ToString("o")
    totalScanned = $out.Count
    items        = $out
  }
  [Console]::Out.Write(($payload | ConvertTo-Json -Depth 4 -Compress))
} catch {
  $err = @{ ok = $false; error = ("Outlook read error: " + $_.Exception.Message) } | ConvertTo-Json -Compress
  [Console]::Out.Write($err)
}

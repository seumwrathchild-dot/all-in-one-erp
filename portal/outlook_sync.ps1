param(
  [int]$MaxItems = 250,
  [int]$MaxSent = 150,
  [string]$Action = "sync"
)

$ErrorActionPreference = "Stop"
[Console]::InputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

function Write-JsonOut($obj) {
  [Console]::Out.Write(($obj | ConvertTo-Json -Depth 10 -Compress))
  exit 0
}

function Esc-Html($val) {
  if ($null -eq $val) { return "" }
  return [System.Net.WebUtility]::HtmlEncode([string]$val)
}

function Plain-ToHtml($plain) {
  $escaped = Esc-Html ([string]$plain)
  $withBr = ($escaped -replace "\r\n", "`n" -replace "\r", "`n" -replace "\n", "<br/>")
  return "<div style=`"font-family:Segoe UI,Arial,sans-serif;font-size:13px;color:#1e293b;line-height:1.5;`">$withBr</div>"
}

function Get-SenderSmtp($item) {
  $smtp = [string]$item.SenderEmailAddress
  if ($item.SenderEmailType -eq "EX") {
    try {
      $exUser = $item.Sender.GetExchangeUser()
      if ($null -ne $exUser -and $exUser.PrimarySmtpAddress) {
        $smtp = [string]$exUser.PrimarySmtpAddress
      }
    } catch {}
  }
  return $smtp.Trim()
}

function Read-FolderItems($folder, $sortField, $maxCount, $folderLabel) {
  $items = $folder.Items
  $items.Sort("[$sortField]", $true)
  $out = New-Object System.Collections.Generic.List[object]
  $item = $items.GetFirst()
  $scanned = 0
  while ($null -ne $item -and $scanned -lt $maxCount) {
    $scanned++
    try {
      if ($item.Class -eq 43) {
        $smtp = Get-SenderSmtp $item
        $bodyText = ""
        try {
          $rawBody = [string]$item.Body
          if ($rawBody) {
            $bodyText = ($rawBody -replace "\s+", " ").Trim()
            if ($bodyText.Length -gt 500) { $bodyText = $bodyText.Substring(0, 500) }
          }
        } catch {}

        $dtRecv = $null
        $dtSent = $null
        try { $dtRecv = $item.ReceivedTime } catch {}
        try { $dtSent = $item.SentOn } catch {}
        $dtMain = if ($folderLabel -eq "sent" -and $dtSent) { $dtSent } elseif ($dtRecv) { $dtRecv } else { $dtSent }
        $epoch = if ($dtMain) { [int64][DateTimeOffset]::new($dtMain.ToUniversalTime()).ToUnixTimeSeconds() } else { 0 }
        $hasAtt = $false
        try { $hasAtt = ($item.Attachments.Count -gt 0) } catch {}
        $convId = ""
        try { $convId = [string]$item.ConversationID } catch {}
        $cc = ""
        try { $cc = [string]$item.CC } catch {}

        $out.Add([pscustomobject]@{
          entryId        = [string]$item.EntryID
          ewsId          = ""
          changeKey      = ""
          conversationId = $convId
          folder         = $folderLabel
          senderName     = [string]$item.SenderName
          senderEmail    = $smtp
          to             = [string]$item.To
          cc             = $cc
          subject        = [string]$item.Subject
          snippet        = $bodyText
          unread         = if ($folderLabel -eq "sent") { $false } else { [bool]$item.UnRead }
          hasAttachments = $hasAtt
          receivedAt     = if ($dtRecv) { $dtRecv.ToString("o") } else { "" }
          sentAt         = if ($dtSent) { $dtSent.ToString("o") } else { "" }
          ts             = $epoch
        }) | Out-Null
      }
    } catch {}
    $item = $items.GetNext()
  }
  return $out
}

try {
  $payloadIn = $null
  try {
    $rawIn = [Console]::In.ReadToEnd()
    if ($rawIn -and $rawIn.Trim()) {
      $payloadIn = $rawIn | ConvertFrom-Json
      if ($payloadIn.action) { $Action = ([string]$payloadIn.action).Trim().ToLower() }
      if ($payloadIn.maxItems) { $MaxItems = [int]$payloadIn.maxItems }
      if ($payloadIn.maxSent) { $MaxSent = [int]$payloadIn.maxSent }
    }
  } catch {}

  try {
    $ol = [Runtime.InteropServices.Marshal]::GetActiveObject("Outlook.Application")
  } catch {
    try {
      $ol = New-Object -ComObject Outlook.Application
    } catch {
      Write-JsonOut @{ ok = $false; error = ("Outlook Classic could not be started: " + $_.Exception.Message) }
    }
  }

  $ns = $ol.GetNamespace("MAPI")
  $account = ""
  try {
    $accts = @($ns.Accounts | ForEach-Object { $_.SmtpAddress } | Where-Object { $_ })
    if ($accts.Count -gt 0) { $account = $accts[0] }
  } catch {}

  $act = $Action.Trim().ToLower()

  if ($act -eq "sync") {
    $inbox = $ns.GetDefaultFolder(6)
    $inboxList = Read-FolderItems $inbox "ReceivedTime" $MaxItems "inbox"
    $inboxUnreadTotal = 0
    try { $inboxUnreadTotal = [int]$inbox.UnReadItemCount } catch {}
    $sentList = New-Object System.Collections.Generic.List[object]
    try {
      $sent = $ns.GetDefaultFolder(5)
      $sentList = Read-FolderItems $sent "SentOn" $MaxSent "sent"
    } catch {}

    Write-JsonOut @{
      ok               = $true
      source           = "outlook_com"
      authMode         = "outlook_com"
      account          = $account
      syncedAt         = (Get-Date).ToUniversalTime().ToString("o")
      totalScanned     = $inboxList.Count
      inboxUnreadTotal = $inboxUnreadTotal
      sentCount        = $sentList.Count
      items            = $inboxList
      sentItems        = $sentList
    }
  }

  if ($act -eq "get_item") {
    $entryId = ([string]$payloadIn.entryId).Trim()
    if (-not $entryId) { throw "Missing entryId." }
    $item = $ns.GetItemFromID($entryId)
    $smtp = Get-SenderSmtp $item
    $toList = New-Object System.Collections.Generic.List[object]
    $ccList = New-Object System.Collections.Generic.List[object]
    try {
      foreach ($r in $item.Recipients) {
        $addr = [string]$r.Address
        try {
          if ($r.AddressEntry -and $r.AddressEntry.Type -eq "EX") {
            $eu = $r.AddressEntry.GetExchangeUser()
            if ($eu -and $eu.PrimarySmtpAddress) { $addr = [string]$eu.PrimarySmtpAddress }
          }
        } catch {}
        $recObj = [pscustomobject]@{ name = [string]$r.Name; email = $addr }
        if ($r.Type -eq 1) { $toList.Add($recObj) | Out-Null }
        elseif ($r.Type -eq 2) { $ccList.Add($recObj) | Out-Null }
      }
    } catch {}
    $atts = New-Object System.Collections.Generic.List[object]
    try {
      for ($i = 1; $i -le $item.Attachments.Count; $i++) {
        $a = $item.Attachments.Item($i)
        $atts.Add([pscustomobject]@{
          id          = "com-att::$entryId::$i"
          name        = [string]$a.FileName
          contentType = "application/octet-stream"
          size        = [int]$a.Size
          isInline    = $false
        }) | Out-Null
      }
    } catch {}
    $html = ""
    try { $html = [string]$item.HTMLBody } catch {}
    $text = ""
    try { $text = [string]$item.Body } catch {}
    if (-not $html -and $text) { $html = Plain-ToHtml $text }
    $recvIso = ""
    try { $recvIso = $item.ReceivedTime.ToString("o") } catch {}
    $sentIso = ""
    try { $sentIso = $item.SentOn.ToString("o") } catch {}

    Write-JsonOut @{
      ok     = $true
      source = "outlook_com"
      item   = @{
        id             = [string]$item.EntryID
        ewsId          = ""
        changeKey      = ""
        conversationId = [string]$item.ConversationID
        subject        = [string]$item.Subject
        senderName     = [string]$item.SenderName
        senderEmail    = $smtp
        toList         = $toList
        ccList         = $ccList
        to             = [string]$item.To
        cc             = [string]$item.CC
        unread         = [bool]$item.UnRead
        hasAttachments = ($atts.Count -gt 0)
        receivedAt     = $recvIso
        sentAt         = $sentIso
        bodyHtml       = $html
        bodyText       = $text
        attachments    = $atts
      }
    }
  }

  if ($act -eq "mark_read") {
    $entryId = ([string]$payloadIn.entryId).Trim()
    if (-not $entryId) { throw "Missing entryId." }
    $isRead = [bool]$payloadIn.isRead
    $item = $ns.GetItemFromID($entryId)
    $item.UnRead = (-not $isRead)
    $item.Save()
    Write-JsonOut @{ ok = $true; id = $entryId; unread = (-not $isRead) }
  }

  if ($act -eq "reply") {
    $entryId = ([string]$payloadIn.entryId).Trim()
    $mode = ([string]$payloadIn.mode).Trim().ToLower()
    if (-not $entryId) { throw "Missing entryId." }
    $item = $ns.GetItemFromID($entryId)
    $r = if ($mode -eq "replyall") { $item.ReplyAll() } elseif ($mode -eq "forward") { $item.Forward() } else { $item.Reply() }
    if ($payloadIn.to -and @($payloadIn.to).Count -gt 0) {
      $r.To = (@($payloadIn.to) | Where-Object { $_ }) -join "; "
    }
    if ($payloadIn.cc -and @($payloadIn.cc).Count -gt 0) {
      $r.CC = (@($payloadIn.cc) | Where-Object { $_ }) -join "; "
    }
    $newHtml = if ($payloadIn.bodyHtml) { [string]$payloadIn.bodyHtml } else { Plain-ToHtml ([string]$payloadIn.body) }
    $r.HTMLBody = $newHtml + "<br/>" + [string]$r.HTMLBody
    $r.Send()
    Write-JsonOut @{ ok = $true; mode = $mode; sentAt = (Get-Date).ToUniversalTime().ToString("o") }
  }

  if ($act -eq "send") {
    $toStr = (@($payloadIn.to) | Where-Object { $_ }) -join "; "
    if (-not $toStr) { throw "At least one recipient (To) is required." }
    $m = $ol.CreateItem(0)
    $m.To = $toStr
    if ($payloadIn.cc -and @($payloadIn.cc).Count -gt 0) {
      $m.CC = (@($payloadIn.cc) | Where-Object { $_ }) -join "; "
    }
    $m.Subject = [string]$payloadIn.subject
    $m.HTMLBody = if ($payloadIn.bodyHtml) { [string]$payloadIn.bodyHtml } else { Plain-ToHtml ([string]$payloadIn.body) }
    $tempFiles = New-Object System.Collections.Generic.List[string]
    try {
      if ($payloadIn.attachments) {
        foreach ($att in @($payloadIn.attachments)) {
          $safeName = ([string]$att.name) -replace '[\\/:*?"<>|]', '_'
          if (-not $safeName) { $safeName = "attachment.bin" }
          $tmpPath = Join-Path ([System.IO.Path]::GetTempPath()) ("erp_mail_" + [Guid]::NewGuid().ToString("N") + "_" + $safeName)
          $bytes = [Convert]::FromBase64String([string]$att.contentBase64)
          [System.IO.File]::WriteAllBytes($tmpPath, $bytes)
          $tempFiles.Add($tmpPath) | Out-Null
          $m.Attachments.Add($tmpPath) | Out-Null
        }
      }
      $m.Send()
    } finally {
      foreach ($tf in $tempFiles) {
        try { Remove-Item -LiteralPath $tf -Force -ErrorAction SilentlyContinue } catch {}
      }
    }
    Write-JsonOut @{ ok = $true; sentAt = (Get-Date).ToUniversalTime().ToString("o") }
  }

  throw "Unknown Outlook COM action: $act"
} catch {
  Write-JsonOut @{ ok = $false; error = ("Outlook COM error: " + $_.Exception.Message) }
}

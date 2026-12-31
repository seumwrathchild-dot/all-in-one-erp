$ErrorActionPreference = "Stop"
[Console]::InputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

function Write-JsonOut($obj) {
  [Console]::Out.Write(($obj | ConvertTo-Json -Depth 10 -Compress))
  exit 0
}

function Esc-Xml($val) {
  if ($null -eq $val) { return "" }
  return [System.Security.SecurityElement]::Escape([string]$val)
}

function Plain-ToHtml($plain) {
  $escaped = Esc-Xml ([string]$plain)
  $withBr = ($escaped -replace "\r\n", "`n" -replace "\r", "`n" -replace "\n", "<br/>")
  return "<div style=`"font-family:Segoe UI,Arial,sans-serif;font-size:13px;color:#1e293b;line-height:1.5;`">$withBr</div>"
}

function Html-ToPlain($html) {
  if (-not $html) { return "" }
  $t = [string]$html
  $t = $t -replace "(?is)<(script|style)[^>]*>.*?</\1>", ""
  $t = $t -replace "(?i)<br\s*/?>", "`n"
  $t = $t -replace "(?i)</(p|div|tr|li|h[1-6])>", "`n"
  $t = $t -replace "<[^>]+>", ""
  $t = [System.Net.WebUtility]::HtmlDecode($t)
  $t = $t -replace "\r\n", "`n"
  $t = $t -replace "[ \t]+\n", "`n"
  $t = $t -replace "\n{3,}", "`n`n"
  return $t.Trim()
}

function Parse-IsoToEpoch($iso) {
  if (-not $iso) { return 0 }
  try {
    return [int64][DateTimeOffset]::Parse([string]$iso).ToUnixTimeSeconds()
  } catch {
    return 0
  }
}

function Invoke-EwsSoap($serverUrl, $username, $password, $soapXml) {
  $req = [System.Net.HttpWebRequest]::Create($serverUrl)
  $req.Method = "POST"
  $req.ContentType = "text/xml; charset=utf-8"
  $req.Timeout = 30000
  $req.ReadWriteTimeout = 30000
  if ($username -and $password) {
    $req.UseDefaultCredentials = $false
    if ($username.Contains("\")) {
      $parts = $username.Split("\", 2)
      $req.Credentials = New-Object System.Net.NetworkCredential($parts[1], $password, $parts[0])
    } else {
      $req.Credentials = New-Object System.Net.NetworkCredential($username, $password)
    }
    $req.PreAuthenticate = $true
  } else {
    $req.UseDefaultCredentials = $true
  }

  $bytes = [System.Text.Encoding]::UTF8.GetBytes($soapXml)
  $req.ContentLength = $bytes.Length
  $stream = $req.GetRequestStream()
  $stream.Write($bytes, 0, $bytes.Length)
  $stream.Close()

  try {
    $resp = $req.GetResponse()
    $reader = New-Object System.IO.StreamReader($resp.GetResponseStream(), [System.Text.Encoding]::UTF8)
    $xmlText = $reader.ReadToEnd()
    $reader.Close()
    $resp.Close()
    return $xmlText
  } catch [System.Net.WebException] {
    $r = $_.Exception.Response
    $status = 0
    $body = ""
    if ($r) {
      try { $status = [int]$r.StatusCode } catch {}
      try {
        $er = New-Object System.IO.StreamReader($r.GetResponseStream(), [System.Text.Encoding]::UTF8)
        $body = $er.ReadToEnd()
        $er.Close()
      } catch {}
      try { $r.Close() } catch {}
    }
    if ($status -eq 401) {
      throw "EWS authentication failed (HTTP 401). Check username/password or Windows domain session."
    }
    if ($body) {
      try {
        $errDoc = [xml]$body
        $faultNode = $errDoc.SelectSingleNode("//*[local-name()='faultstring']")
        if ($faultNode -and $faultNode.InnerText) {
          throw ("EWS HTTP $status fault: " + $faultNode.InnerText)
        }
      } catch {
        if ($_.Exception.Message -like "EWS HTTP*") { throw }
      }
    }
    if ($status -gt 0) {
      throw ("EWS HTTP $status error: " + $_.Exception.Message)
    }
    throw ("EWS connection failed: " + $_.Exception.Message)
  }
}

function New-NsManager($doc) {
  $nsm = New-Object System.Xml.XmlNamespaceManager($doc.NameTable)
  $nsm.AddNamespace("s", "http://schemas.xmlsoap.org/soap/envelope/")
  $nsm.AddNamespace("m", "http://schemas.microsoft.com/exchange/services/2006/messages")
  $nsm.AddNamespace("t", "http://schemas.microsoft.com/exchange/services/2006/types")
  return ,$nsm
}

function Assert-EwsResponseOk($doc, $nsm) {
  $msgNode = $doc.SelectSingleNode("//m:ResponseMessages/*", $nsm)
  if ($null -eq $msgNode) { return }
  $cls = $msgNode.GetAttribute("ResponseClass")
  if ($cls -and $cls -ne "Success") {
    $code = ""
    $text = ""
    $cn = $msgNode.SelectSingleNode("m:ResponseCode", $nsm)
    $tn = $msgNode.SelectSingleNode("m:MessageText", $nsm)
    if ($cn) { $code = $cn.InnerText }
    if ($tn) { $text = $tn.InnerText }
    throw "EWS error ($code): $text"
  }
}

function Get-NodeText($node, $xpath, $nsm) {
  if ($null -eq $node) { return "" }
  $n = $node.SelectSingleNode($xpath, $nsm)
  if ($null -eq $n) { return "" }
  return [string]$n.InnerText
}

function Get-FreshChangeKey($serverUrl, $username, $password, $ewsId) {
  $idEsc = Esc-Xml $ewsId
  $soap = @"
<?xml version="1.0" encoding="utf-8"?>
<soap:Envelope xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
               xmlns:m="http://schemas.microsoft.com/exchange/services/2006/messages"
               xmlns:t="http://schemas.microsoft.com/exchange/services/2006/types"
               xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/">
  <soap:Header>
    <t:RequestServerVersion Version="Exchange2013_SP1" />
  </soap:Header>
  <soap:Body>
    <m:GetItem>
      <m:ItemShape>
        <t:BaseShape>IdOnly</t:BaseShape>
      </m:ItemShape>
      <m:ItemIds>
        <t:ItemId Id="$idEsc" />
      </m:ItemIds>
    </m:GetItem>
  </soap:Body>
</soap:Envelope>
"@
  $xml = Invoke-EwsSoap $serverUrl $username $password $soap
  $doc = [xml]$xml
  $nsm = New-NsManager $doc
  Assert-EwsResponseOk $doc $nsm
  $itemIdNode = $doc.SelectSingleNode("//t:ItemId", $nsm)
  if ($null -eq $itemIdNode) { throw "Item not found in Exchange." }
  return [string]$itemIdNode.GetAttribute("ChangeKey")
}

function Get-InboxFolderStats($serverUrl, $username, $password) {
  $soap = @"
<?xml version="1.0" encoding="utf-8"?>
<soap:Envelope xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
               xmlns:m="http://schemas.microsoft.com/exchange/services/2006/messages"
               xmlns:t="http://schemas.microsoft.com/exchange/services/2006/types"
               xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/">
  <soap:Header>
    <t:RequestServerVersion Version="Exchange2013_SP1" />
  </soap:Header>
  <soap:Body>
    <m:GetFolder>
      <m:FolderShape>
        <t:BaseShape>Default</t:BaseShape>
      </m:FolderShape>
      <m:FolderIds>
        <t:DistinguishedFolderId Id="inbox" />
      </m:FolderIds>
    </m:GetFolder>
  </soap:Body>
</soap:Envelope>
"@
  $xml = Invoke-EwsSoap $serverUrl $username $password $soap
  $doc = [xml]$xml
  $nsm = New-NsManager $doc
  Assert-EwsResponseOk $doc $nsm
  $folder = $doc.SelectSingleNode("//t:Folder", $nsm)
  $total = 0
  $unread = 0
  try { $total = [int](Get-NodeText $folder "t:TotalCount" $nsm) } catch {}
  try { $unread = [int](Get-NodeText $folder "t:UnreadCount" $nsm) } catch {}
  return @{ totalCount = $total; unreadCount = $unread }
}

function Find-FolderMessages($serverUrl, $username, $password, $folderId, $maxEntries, $sortField, $folderLabel) {
  $soap = @"
<?xml version="1.0" encoding="utf-8"?>
<soap:Envelope xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
               xmlns:m="http://schemas.microsoft.com/exchange/services/2006/messages"
               xmlns:t="http://schemas.microsoft.com/exchange/services/2006/types"
               xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/">
  <soap:Header>
    <t:RequestServerVersion Version="Exchange2013_SP1" />
  </soap:Header>
  <soap:Body>
    <m:FindItem Traversal="Shallow">
      <m:ItemShape>
        <t:BaseShape>IdOnly</t:BaseShape>
        <t:AdditionalProperties>
          <t:FieldURI FieldURI="item:Subject" />
          <t:FieldURI FieldURI="item:Preview" />
          <t:FieldURI FieldURI="item:DateTimeReceived" />
          <t:FieldURI FieldURI="item:DateTimeSent" />
          <t:FieldURI FieldURI="item:HasAttachments" />
          <t:FieldURI FieldURI="item:ConversationId" />
          <t:FieldURI FieldURI="item:DisplayTo" />
          <t:FieldURI FieldURI="item:DisplayCc" />
          <t:FieldURI FieldURI="message:From" />
          <t:FieldURI FieldURI="message:IsRead" />
        </t:AdditionalProperties>
      </m:ItemShape>
      <m:IndexedPageItemView MaxEntriesReturned="$maxEntries" Offset="0" BasePoint="Beginning" />
      <m:SortOrder>
        <t:FieldOrder Order="Descending">
          <t:FieldURI FieldURI="$sortField" />
        </t:FieldOrder>
      </m:SortOrder>
      <m:ParentFolderIds>
        <t:DistinguishedFolderId Id="$folderId" />
      </m:ParentFolderIds>
    </m:FindItem>
  </soap:Body>
</soap:Envelope>
"@
  $xml = Invoke-EwsSoap $serverUrl $username $password $soap
  $doc = [xml]$xml
  $nsm = New-NsManager $doc
  Assert-EwsResponseOk $doc $nsm
  $msgs = $doc.SelectNodes("//t:Message", $nsm)
  $list = New-Object System.Collections.Generic.List[object]
  if ($null -eq $msgs) { return $list }

  foreach ($m in $msgs) {
    $idNode = $m.SelectSingleNode("t:ItemId", $nsm)
    if ($null -eq $idNode) { continue }
    $ewsId = [string]$idNode.GetAttribute("Id")
    $changeKey = [string]$idNode.GetAttribute("ChangeKey")
    $convNode = $m.SelectSingleNode("t:ConversationId", $nsm)
    $convId = if ($convNode) { [string]$convNode.GetAttribute("Id") } else { "" }

    $fromName = Get-NodeText $m "t:From/t:Mailbox/t:Name" $nsm
    $fromEmail = Get-NodeText $m "t:From/t:Mailbox/t:EmailAddress" $nsm
    $preview = Get-NodeText $m "t:Preview" $nsm
    if ($preview) {
      $preview = ($preview -replace "\s+", " ").Trim()
      if ($preview.Length -gt 500) { $preview = $preview.Substring(0, 500) }
    }
    $receivedAt = Get-NodeText $m "t:DateTimeReceived" $nsm
    $sentAt = Get-NodeText $m "t:DateTimeSent" $nsm
    $tsSrc = if ($folderLabel -eq "sent" -and $sentAt) { $sentAt } elseif ($receivedAt) { $receivedAt } else { $sentAt }
    $epoch = Parse-IsoToEpoch $tsSrc
    $isReadRaw = (Get-NodeText $m "t:IsRead" $nsm).ToLower()
    $unread = if ($folderLabel -eq "sent") { $false } else { $isReadRaw -ne "true" }
    $hasAtt = ((Get-NodeText $m "t:HasAttachments" $nsm).ToLower() -eq "true")

    $list.Add([pscustomobject]@{
      entryId        = $ewsId
      ewsId          = $ewsId
      changeKey      = $changeKey
      conversationId = $convId
      folder         = $folderLabel
      senderName     = $fromName
      senderEmail    = $fromEmail
      to             = (Get-NodeText $m "t:DisplayTo" $nsm)
      cc             = (Get-NodeText $m "t:DisplayCc" $nsm)
      subject        = (Get-NodeText $m "t:Subject" $nsm)
      snippet        = $preview
      unread         = $unread
      hasAttachments = $hasAtt
      receivedAt     = $receivedAt
      sentAt         = $sentAt
      ts             = $epoch
    }) | Out-Null
  }
  return ,$list
}

function Build-RecipientXml($tag, $emails) {
  if ($null -eq $emails) { return "" }
  $clean = @($emails | ForEach-Object { ([string]$_).Trim() } | Where-Object { $_ })
  if ($clean.Count -eq 0) { return "" }
  $inner = ($clean | ForEach-Object { "<t:Mailbox><t:EmailAddress>" + (Esc-Xml $_) + "</t:EmailAddress></t:Mailbox>" }) -join ""
  return "<t:$tag>$inner</t:$tag>"
}

try {
  $rawInput = [Console]::In.ReadToEnd()
  if (-not $rawInput -or -not $rawInput.Trim()) {
    throw "Missing JSON input payload on stdin."
  }
  $cfg = $rawInput | ConvertFrom-Json
  $action = ([string]$cfg.action).Trim().ToLower()
  $serverUrl = ([string]$cfg.serverUrl).Trim()
  if (-not $serverUrl) { $serverUrl = "https://webmail.waltonbd.com/EWS/Exchange.asmx" }
  $account = ([string]$cfg.email).Trim()
  $username = ([string]$cfg.username).Trim()
  $password = [string]$cfg.password
  $authMode = if ($username -and $password) { "explicit" } else { "windows_integrated" }

  if ($action -eq "test") {
    $stats = Get-InboxFolderStats $serverUrl $username $password
    Write-JsonOut @{
      ok          = $true
      source      = "ews"
      authMode    = $authMode
      serverUrl   = $serverUrl
      account     = $account
      totalCount  = $stats.totalCount
      unreadCount = $stats.unreadCount
    }
  }

  if ($action -eq "sync") {
    $maxItems = if ($cfg.maxItems) { [int]$cfg.maxItems } else { 250 }
    $maxSent = if ($cfg.maxSent) { [int]$cfg.maxSent } else { 150 }
    $stats = Get-InboxFolderStats $serverUrl $username $password
    $inboxList = Find-FolderMessages $serverUrl $username $password "inbox" $maxItems "item:DateTimeReceived" "inbox"
    $sentList = New-Object System.Collections.Generic.List[object]
    try {
      $sentList = Find-FolderMessages $serverUrl $username $password "sentitems" $maxSent "item:DateTimeSent" "sent"
    } catch {}
    Write-JsonOut @{
      ok               = $true
      source           = "ews"
      authMode         = $authMode
      account          = $account
      syncedAt         = (Get-Date).ToUniversalTime().ToString("o")
      totalScanned     = $inboxList.Count
      inboxTotal       = $stats.totalCount
      inboxUnreadTotal = $stats.unreadCount
      sentCount        = $sentList.Count
      items            = $inboxList
      sentItems        = $sentList
    }
  }

  if ($action -eq "get_item") {
    $ewsId = ([string]$cfg.ewsId).Trim()
    if (-not $ewsId) { throw "Missing ewsId." }
    $idEsc = Esc-Xml $ewsId

    $soapWithText = @"
<?xml version="1.0" encoding="utf-8"?>
<soap:Envelope xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
               xmlns:m="http://schemas.microsoft.com/exchange/services/2006/messages"
               xmlns:t="http://schemas.microsoft.com/exchange/services/2006/types"
               xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/">
  <soap:Header>
    <t:RequestServerVersion Version="Exchange2013_SP1" />
  </soap:Header>
  <soap:Body>
    <m:GetItem>
      <m:ItemShape>
        <t:BaseShape>IdOnly</t:BaseShape>
        <t:BodyType>HTML</t:BodyType>
        <t:AdditionalProperties>
          <t:FieldURI FieldURI="item:Subject" />
          <t:FieldURI FieldURI="item:Body" />
          <t:FieldURI FieldURI="item:TextBody" />
          <t:FieldURI FieldURI="item:DateTimeReceived" />
          <t:FieldURI FieldURI="item:DateTimeSent" />
          <t:FieldURI FieldURI="item:ConversationId" />
          <t:FieldURI FieldURI="item:HasAttachments" />
          <t:FieldURI FieldURI="item:Attachments" />
          <t:FieldURI FieldURI="message:From" />
          <t:FieldURI FieldURI="message:ToRecipients" />
          <t:FieldURI FieldURI="message:CcRecipients" />
          <t:FieldURI FieldURI="message:IsRead" />
        </t:AdditionalProperties>
      </m:ItemShape>
      <m:ItemIds>
        <t:ItemId Id="$idEsc" />
      </m:ItemIds>
    </m:GetItem>
  </soap:Body>
</soap:Envelope>
"@
    $doc = $null
    $nsm = $null
    try {
      $xml = Invoke-EwsSoap $serverUrl $username $password $soapWithText
      $doc = [xml]$xml
      $nsm = New-NsManager $doc
      Assert-EwsResponseOk $doc $nsm
    } catch {
      if ($_.Exception.Message -match "TextBody|InvalidProperty") {
        $soapNoText = $soapWithText -replace '<t:FieldURI FieldURI="item:TextBody" />', ''
        $xml = Invoke-EwsSoap $serverUrl $username $password $soapNoText
        $doc = [xml]$xml
        $nsm = New-NsManager $doc
        Assert-EwsResponseOk $doc $nsm
      } else {
        throw
      }
    }

    $m = $doc.SelectSingleNode("//t:Message", $nsm)
    if ($null -eq $m) { throw "Message not found." }
    $idNode = $m.SelectSingleNode("t:ItemId", $nsm)
    $convNode = $m.SelectSingleNode("t:ConversationId", $nsm)

    $toList = New-Object System.Collections.Generic.List[object]
    $toNodes = $m.SelectNodes("t:ToRecipients/t:Mailbox", $nsm)
    if ($toNodes) {
      foreach ($mb in $toNodes) {
        $toList.Add([pscustomobject]@{
          name  = Get-NodeText $mb "t:Name" $nsm
          email = Get-NodeText $mb "t:EmailAddress" $nsm
        }) | Out-Null
      }
    }

    $ccList = New-Object System.Collections.Generic.List[object]
    $ccNodes = $m.SelectNodes("t:CcRecipients/t:Mailbox", $nsm)
    if ($ccNodes) {
      foreach ($mb in $ccNodes) {
        $ccList.Add([pscustomobject]@{
          name  = Get-NodeText $mb "t:Name" $nsm
          email = Get-NodeText $mb "t:EmailAddress" $nsm
        }) | Out-Null
      }
    }

    $atts = New-Object System.Collections.Generic.List[object]
    $attNodes = $m.SelectNodes("t:Attachments/t:FileAttachment", $nsm)
    if ($attNodes) {
      foreach ($an in $attNodes) {
        $aidNode = $an.SelectSingleNode("t:AttachmentId", $nsm)
        $aid = if ($aidNode) { [string]$aidNode.GetAttribute("Id") } else { "" }
        $sz = 0
        try { $sz = [int](Get-NodeText $an "t:Size" $nsm) } catch {}
        $isInl = ((Get-NodeText $an "t:IsInline" $nsm).ToLower() -eq "true")
        $atts.Add([pscustomobject]@{
          id          = $aid
          name        = Get-NodeText $an "t:Name" $nsm
          contentType = Get-NodeText $an "t:ContentType" $nsm
          size        = $sz
          isInline    = $isInl
        }) | Out-Null
      }
    }

    $bodyHtml = Get-NodeText $m "t:Body" $nsm
    $bodyText = Get-NodeText $m "t:TextBody" $nsm
    if (-not $bodyText -and $bodyHtml) {
      $bodyText = Html-ToPlain $bodyHtml
    }
    $toDisplay = ($toList | ForEach-Object { if ($_.name -and $_.email) { "$($_.name) <$($_.email)>" } elseif ($_.email) { $_.email } else { $_.name } }) -join "; "
    $ccDisplay = ($ccList | ForEach-Object { if ($_.name -and $_.email) { "$($_.name) <$($_.email)>" } elseif ($_.email) { $_.email } else { $_.name } }) -join "; "

    Write-JsonOut @{
      ok     = $true
      source = "ews"
      item   = @{
        id             = if ($idNode) { [string]$idNode.GetAttribute("Id") } else { $ewsId }
        ewsId          = if ($idNode) { [string]$idNode.GetAttribute("Id") } else { $ewsId }
        changeKey      = if ($idNode) { [string]$idNode.GetAttribute("ChangeKey") } else { "" }
        conversationId = if ($convNode) { [string]$convNode.GetAttribute("Id") } else { "" }
        subject        = Get-NodeText $m "t:Subject" $nsm
        senderName     = Get-NodeText $m "t:From/t:Mailbox/t:Name" $nsm
        senderEmail    = Get-NodeText $m "t:From/t:Mailbox/t:EmailAddress" $nsm
        toList         = $toList
        ccList         = $ccList
        to             = $toDisplay
        cc             = $ccDisplay
        unread         = ((Get-NodeText $m "t:IsRead" $nsm).ToLower() -ne "true")
        hasAttachments = ($atts.Count -gt 0 -or (Get-NodeText $m "t:HasAttachments" $nsm).ToLower() -eq "true")
        receivedAt     = Get-NodeText $m "t:DateTimeReceived" $nsm
        sentAt         = Get-NodeText $m "t:DateTimeSent" $nsm
        bodyHtml       = $bodyHtml
        bodyText       = $bodyText
        attachments    = $atts
      }
    }
  }

  if ($action -eq "get_attachment") {
    $attId = ([string]$cfg.attachmentId).Trim()
    if (-not $attId) { throw "Missing attachmentId." }
    $attEsc = Esc-Xml $attId
    $soap = @"
<?xml version="1.0" encoding="utf-8"?>
<soap:Envelope xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
               xmlns:m="http://schemas.microsoft.com/exchange/services/2006/messages"
               xmlns:t="http://schemas.microsoft.com/exchange/services/2006/types"
               xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/">
  <soap:Header>
    <t:RequestServerVersion Version="Exchange2013_SP1" />
  </soap:Header>
  <soap:Body>
    <m:GetAttachment>
      <m:AttachmentIds>
        <t:AttachmentId Id="$attEsc" />
      </m:AttachmentIds>
    </m:GetAttachment>
  </soap:Body>
</soap:Envelope>
"@
    $xml = Invoke-EwsSoap $serverUrl $username $password $soap
    $doc = [xml]$xml
    $nsm = New-NsManager $doc
    Assert-EwsResponseOk $doc $nsm
    $fa = $doc.SelectSingleNode("//t:FileAttachment", $nsm)
    if ($null -eq $fa) { throw "Attachment not found." }
    Write-JsonOut @{
      ok            = $true
      name          = Get-NodeText $fa "t:Name" $nsm
      contentType   = (Get-NodeText $fa "t:ContentType" $nsm)
      contentBase64 = (Get-NodeText $fa "t:Content" $nsm)
    }
  }

  if ($action -eq "mark_read") {
    $ewsId = ([string]$cfg.ewsId).Trim()
    if (-not $ewsId) { throw "Missing ewsId." }
    $isRead = [bool]$cfg.isRead
    $ck = Get-FreshChangeKey $serverUrl $username $password $ewsId
    $idEsc = Esc-Xml $ewsId
    $ckEsc = Esc-Xml $ck
    $readBool = if ($isRead) { "true" } else { "false" }
    $soap = @"
<?xml version="1.0" encoding="utf-8"?>
<soap:Envelope xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
               xmlns:m="http://schemas.microsoft.com/exchange/services/2006/messages"
               xmlns:t="http://schemas.microsoft.com/exchange/services/2006/types"
               xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/">
  <soap:Header>
    <t:RequestServerVersion Version="Exchange2013_SP1" />
  </soap:Header>
  <soap:Body>
    <m:UpdateItem MessageDisposition="SaveOnly" ConflictResolution="AlwaysOverwrite">
      <m:ItemChanges>
        <t:ItemChange>
          <t:ItemId Id="$idEsc" ChangeKey="$ckEsc" />
          <t:Updates>
            <t:SetItemField>
              <t:FieldURI FieldURI="message:IsRead" />
              <t:Message>
                <t:IsRead>$readBool</t:IsRead>
              </t:Message>
            </t:SetItemField>
          </t:Updates>
        </t:ItemChange>
      </m:ItemChanges>
    </m:UpdateItem>
  </soap:Body>
</soap:Envelope>
"@
    $xml = Invoke-EwsSoap $serverUrl $username $password $soap
    $doc = [xml]$xml
    $nsm = New-NsManager $doc
    Assert-EwsResponseOk $doc $nsm
    Write-JsonOut @{ ok = $true; id = $ewsId; unread = (-not $isRead) }
  }

  if ($action -eq "reply") {
    $ewsId = ([string]$cfg.ewsId).Trim()
    $mode = ([string]$cfg.mode).Trim().ToLower()
    if (-not $ewsId) { throw "Missing ewsId." }
    if ($mode -notin @("reply", "replyall", "forward")) { throw "Invalid reply mode." }
    $toXml = Build-RecipientXml "ToRecipients" $cfg.to
    $ccXml = Build-RecipientXml "CcRecipients" $cfg.cc
    if ($mode -eq "forward" -and -not $toXml) {
      throw "At least one recipient (To) is required to forward an email."
    }
    $html = if ($cfg.bodyHtml) { [string]$cfg.bodyHtml } else { Plain-ToHtml ([string]$cfg.body) }
    $htmlEsc = Esc-Xml $html
    $ck = Get-FreshChangeKey $serverUrl $username $password $ewsId
    $idEsc = Esc-Xml $ewsId
    $ckEsc = Esc-Xml $ck
    $tagName = if ($mode -eq "replyall") { "ReplyAllToItem" } elseif ($mode -eq "forward") { "ForwardItem" } else { "ReplyToItem" }
    $soap = @"
<?xml version="1.0" encoding="utf-8"?>
<soap:Envelope xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
               xmlns:m="http://schemas.microsoft.com/exchange/services/2006/messages"
               xmlns:t="http://schemas.microsoft.com/exchange/services/2006/types"
               xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/">
  <soap:Header>
    <t:RequestServerVersion Version="Exchange2013_SP1" />
  </soap:Header>
  <soap:Body>
    <m:CreateItem MessageDisposition="SendAndSaveCopy">
      <m:Items>
        <t:$tagName>
          $toXml
          $ccXml
          <t:ReferenceItemId Id="$idEsc" ChangeKey="$ckEsc" />
          <t:NewBodyContent BodyType="HTML">$htmlEsc</t:NewBodyContent>
        </t:$tagName>
      </m:Items>
    </m:CreateItem>
  </soap:Body>
</soap:Envelope>
"@
    $xml = Invoke-EwsSoap $serverUrl $username $password $soap
    $doc = [xml]$xml
    $nsm = New-NsManager $doc
    Assert-EwsResponseOk $doc $nsm
    Write-JsonOut @{ ok = $true; mode = $mode; sentAt = (Get-Date).ToUniversalTime().ToString("o") }
  }

  if ($action -eq "send") {
    $toXml = Build-RecipientXml "ToRecipients" $cfg.to
    $ccXml = Build-RecipientXml "CcRecipients" $cfg.cc
    if (-not $toXml) { throw "At least one recipient (To) is required." }
    $subjEsc = Esc-Xml ([string]$cfg.subject)
    $html = if ($cfg.bodyHtml) { [string]$cfg.bodyHtml } else { Plain-ToHtml ([string]$cfg.body) }
    $htmlEsc = Esc-Xml $html
    $atts = if ($cfg.attachments) { @($cfg.attachments) } else { @() }

    if ($atts.Count -eq 0) {
      $soap = @"
<?xml version="1.0" encoding="utf-8"?>
<soap:Envelope xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
               xmlns:m="http://schemas.microsoft.com/exchange/services/2006/messages"
               xmlns:t="http://schemas.microsoft.com/exchange/services/2006/types"
               xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/">
  <soap:Header>
    <t:RequestServerVersion Version="Exchange2013_SP1" />
  </soap:Header>
  <soap:Body>
    <m:CreateItem MessageDisposition="SendAndSaveCopy">
      <m:SavedItemFolderId>
        <t:DistinguishedFolderId Id="sentitems" />
      </m:SavedItemFolderId>
      <m:Items>
        <t:Message>
          <t:Subject>$subjEsc</t:Subject>
          <t:Body BodyType="HTML">$htmlEsc</t:Body>
          $toXml
          $ccXml
        </t:Message>
      </m:Items>
    </m:CreateItem>
  </soap:Body>
</soap:Envelope>
"@
      $xml = Invoke-EwsSoap $serverUrl $username $password $soap
      $doc = [xml]$xml
      $nsm = New-NsManager $doc
      Assert-EwsResponseOk $doc $nsm
    } else {
      # 1. Create draft
      $draftSoap = @"
<?xml version="1.0" encoding="utf-8"?>
<soap:Envelope xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
               xmlns:m="http://schemas.microsoft.com/exchange/services/2006/messages"
               xmlns:t="http://schemas.microsoft.com/exchange/services/2006/types"
               xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/">
  <soap:Header>
    <t:RequestServerVersion Version="Exchange2013_SP1" />
  </soap:Header>
  <soap:Body>
    <m:CreateItem MessageDisposition="SaveOnly">
      <m:SavedItemFolderId>
        <t:DistinguishedFolderId Id="drafts" />
      </m:SavedItemFolderId>
      <m:Items>
        <t:Message>
          <t:Subject>$subjEsc</t:Subject>
          <t:Body BodyType="HTML">$htmlEsc</t:Body>
          $toXml
          $ccXml
        </t:Message>
      </m:Items>
    </m:CreateItem>
  </soap:Body>
</soap:Envelope>
"@
      $draftXml = Invoke-EwsSoap $serverUrl $username $password $draftSoap
      $draftDoc = [xml]$draftXml
      $draftNsm = New-NsManager $draftDoc
      Assert-EwsResponseOk $draftDoc $draftNsm
      $draftIdNode = $draftDoc.SelectSingleNode("//t:ItemId", $draftNsm)
      if ($null -eq $draftIdNode) { throw "Failed to create draft message for attachments." }
      $draftId = [string]$draftIdNode.GetAttribute("Id")
      $draftCk = [string]$draftIdNode.GetAttribute("ChangeKey")

      # 2. Attach files
      $attXmlItems = ($atts | ForEach-Object {
        $n = Esc-Xml ([string]$_.name)
        $ct = if ($_.contentType) { Esc-Xml ([string]$_.contentType) } else { "application/octet-stream" }
        $b64 = [string]$_.contentBase64
        "<t:FileAttachment><t:Name>$n</t:Name><t:ContentType>$ct</t:ContentType><t:Content>$b64</t:Content></t:FileAttachment>"
      }) -join ""
      $dIdEsc = Esc-Xml $draftId
      $dCkEsc = Esc-Xml $draftCk
      $attachSoap = @"
<?xml version="1.0" encoding="utf-8"?>
<soap:Envelope xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
               xmlns:m="http://schemas.microsoft.com/exchange/services/2006/messages"
               xmlns:t="http://schemas.microsoft.com/exchange/services/2006/types"
               xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/">
  <soap:Header>
    <t:RequestServerVersion Version="Exchange2013_SP1" />
  </soap:Header>
  <soap:Body>
    <m:CreateAttachment>
      <m:ParentItemId Id="$dIdEsc" ChangeKey="$dCkEsc" />
      <m:Attachments>
        $attXmlItems
      </m:Attachments>
    </m:CreateAttachment>
  </soap:Body>
</soap:Envelope>
"@
      $attachXml = Invoke-EwsSoap $serverUrl $username $password $attachSoap
      $attachDoc = [xml]$attachXml
      $attachNsm = New-NsManager $attachDoc
      Assert-EwsResponseOk $attachDoc $attachNsm

      # 3. Fetch latest ChangeKey & send
      $freshCk = Get-FreshChangeKey $serverUrl $username $password $draftId
      $freshCkEsc = Esc-Xml $freshCk
      $sendSoap = @"
<?xml version="1.0" encoding="utf-8"?>
<soap:Envelope xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
               xmlns:m="http://schemas.microsoft.com/exchange/services/2006/messages"
               xmlns:t="http://schemas.microsoft.com/exchange/services/2006/types"
               xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/">
  <soap:Header>
    <t:RequestServerVersion Version="Exchange2013_SP1" />
  </soap:Header>
  <soap:Body>
    <m:SendItem SaveItemToFolder="true">
      <m:ItemIds>
        <t:ItemId Id="$dIdEsc" ChangeKey="$freshCkEsc" />
      </m:ItemIds>
      <m:SavedItemFolderId>
        <t:DistinguishedFolderId Id="sentitems" />
      </m:SavedItemFolderId>
    </m:SendItem>
  </soap:Body>
</soap:Envelope>
"@
      $sendXml = Invoke-EwsSoap $serverUrl $username $password $sendSoap
      $sendDoc = [xml]$sendXml
      $sendNsm = New-NsManager $sendDoc
      Assert-EwsResponseOk $sendDoc $sendNsm
    }

    Write-JsonOut @{ ok = $true; sentAt = (Get-Date).ToUniversalTime().ToString("o") }
  }

  throw "Unknown action: $action"
} catch {
  Write-JsonOut @{ ok = $false; error = $_.Exception.Message }
}

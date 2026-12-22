param(
    [Parameter(Mandatory)][string]$Request,
    [Parameter(Mandatory)][ValidatePattern('^[a-f0-9]{64}$')][string]$Key
)

$ErrorActionPreference = 'Stop'
$proposal = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($Request)) | ConvertFrom-Json
if ($proposal.title -isnot [string] -or [string]::IsNullOrWhiteSpace($proposal.title)) {
    throw 'The reminder needs a title.'
}

$culture = [Globalization.CultureInfo]::InvariantCulture
$localTime = [datetime]::ParseExact($proposal.localDueAt, "yyyy-MM-dd'T'HH:mm", $culture)
$zone = [TimeZoneInfo]::Local
if ($zone.IsInvalidTime($localTime) -or $zone.IsAmbiguousTime($localTime)) {
    throw 'This time is ambiguous or unavailable in the local time zone.'
}
$dueUtc = [TimeZoneInfo]::ConvertTimeToUtc($localTime, $zone)
if ($dueUtc -le [datetime]::UtcNow) {
    throw 'The reminder time has passed.'
}

$owner = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$taskName = "LPY-Reminder-$owner-$Key"
$taskPath = [string][char]92
$powershell = Join-Path $PSHOME 'powershell.exe'
$titleData = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($proposal.title))
$popupScript = @"
$body = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('$titleData'))
$shell = New-Object -ComObject WScript.Shell
[void]$shell.Popup($body, 60, 'LPY Reminder', 4160)
"@
$popupCommand = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($popupScript))
$arguments = "-NoProfile -NonInteractive -WindowStyle Hidden -EncodedCommand $popupCommand"

$task = Get-ScheduledTask -TaskName $taskName -TaskPath $taskPath -ErrorAction SilentlyContinue
$status = 'already_scheduled'
if ($null -eq $task) {
    $action = New-ScheduledTaskAction -Execute $powershell -Argument $arguments
    $trigger = New-ScheduledTaskTrigger -Once -At $localTime
    $trigger.StartBoundary = ([datetimeoffset]$dueUtc).ToString("yyyy-MM-dd'T'HH:mm:sszzz", $culture)
    $principal = New-ScheduledTaskPrincipal -UserId $owner -LogonType Interactive
    $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Minutes 2)
    try {
        Register-ScheduledTask -TaskName $taskName -TaskPath $taskPath -Action $action -Trigger $trigger -Principal $principal -Settings $settings | Out-Null
        $status = 'scheduled'
    } catch {
        if ($null -eq (Get-ScheduledTask -TaskName $taskName -TaskPath $taskPath -ErrorAction SilentlyContinue)) {
            throw
        }
    }
    $task = Get-ScheduledTask -TaskName $taskName -TaskPath $taskPath
}

$info = Get-ScheduledTaskInfo -TaskName $taskName -TaskPath $taskPath
$trigger = if ($task.Triggers.Count -eq 1) { $task.Triggers[0] } else { $null }
$boundary = if ($null -ne $trigger) {
    [datetimeoffset]::Parse($trigger.StartBoundary, $culture)
} else {
    [datetimeoffset]::MinValue
}
$scheduledDue = $boundary.UtcDateTime
$principalId = $task.Principal.UserId
$acceptedPrincipals = @(
    $owner,
    [Security.Principal.WindowsIdentity]::GetCurrent().Name,
    [Environment]::UserName
)
if ($principalId -match '^S-1-') {
    $taskOwner = $principalId
} else {
    try {
        $taskOwner = ([Security.Principal.NTAccount]$principalId).Translate(
            [Security.Principal.SecurityIdentifier]
        ).Value
    } catch {
        $taskOwner = $null
    }
}
if ($task.State -ne 'Ready') {
    throw 'Windows Task Scheduler did not leave the reminder task ready.'
}
if ($taskOwner -ne $owner -and $principalId -notin $acceptedPrincipals) {
    throw 'The reminder task is associated with a different Windows user.'
}
if ($null -eq $trigger -or
    $trigger.StartBoundary -notmatch '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$' -or
    $scheduledDue -ne $dueUtc) {
    throw 'The reminder task has a different or invalid run time.'
}
if ($task.Actions.Count -ne 1 -or
    $task.Actions[0].Execute -ne $powershell -or
    $task.Actions[0].Arguments -cne $arguments) {
    throw 'The reminder task has a different action.'
}
if ($null -ne $task.Actions[0].WorkingDirectory -and
    $task.Actions[0].WorkingDirectory -ne '') {
    throw 'The reminder task has a different working directory.'
}
if ($info.NextRunTime -eq [datetime]::MinValue -or
    $info.NextRunTime.ToString('yyyy-MM-ddTHH:mm', $culture) -ne $localTime.ToString('yyyy-MM-ddTHH:mm', $culture)) {
    throw 'Windows Task Scheduler did not report the expected next run time.'
}

[pscustomobject]@{
    taskName = $taskName
    nextRunAt = ([datetimeoffset]$info.NextRunTime).ToString('o', $culture)
    status = $status
} | ConvertTo-Json -Compress

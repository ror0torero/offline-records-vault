# Reviewer walkthrough

The walkthrough uses a synthetic record and an attachment you create for the demo. It exercises one scenario where two devices update the same record while disconnected.

## Start a clean demo

Run `npm start` from a fresh checkout with Node.js 24.9 or later, or use the following PowerShell commands to start a separate Compose project. The container uses its own SQLite volume.

```powershell
$env:VAULT_HOST_PORT = '4174'
docker compose -p vault-review up --build --wait --wait-timeout 90
Invoke-RestMethod 'http://127.0.0.1:4174/ready'
```

Use port `4173` for Node.js or `4174` for this Compose run.

## Resolve an offline conflict and recover a file

1. Open `/?device=a` and `/?device=b` in separate tabs. Both show the sample **Device warranty** record.
2. Select **Simulate offline** in both tabs. Save two different notes on the sample record. On Device A, attach a small text file containing synthetic text.
3. On Device A, expand **Recover local changes** and choose **Export pending edits**. The download includes its saved note. Choose **Save local copy** on the queued attachment to download its original bytes.
4. Reconnect both tabs. Select **Sync now** on Device A after both edits reach the server. Both notes appear under **Resolve conflicting notes**. Keep one version and sync Device B. Both tabs show the chosen note, and Device B can download the file.
5. On Device A, open **Load recent versions**, expand **Version 1**, and restore its notes. Sync Device B again. Restoring adds a new version to history.

For a real disconnect, load the demo once online, then disable the network in browser dev tools and reload. The page and records remain available from that device's local storage. Reconnect before trying to download a published attachment from the server.

## Accessibility status

The browser suite checks keyboard operation, preservation of focus after saving and exporting, status-region semantics, English and Hindi accessible names, and reflow at 320 CSS pixels.

On 30 November 2026, the project owner confirmed that Windows Narrator in Microsoft Edge spoke the Notes label, save confirmation, and export status in the English demo. The manual check covered those three items. Use the following walkthrough for broader coverage.

| Step | Expected spoken cues |
|---|---|
| Tab to the page and activate **Skip to records** | The main landmark receives focus. The records heading and list can be reached from there. |
| Open a record and tab through its fields | The record details heading, **Title**, **Notes**, and optional **Renewal date** are distinguishable. |
| Save a changed note with the keyboard | **Saved on this device** is announced and focus stays on **Save record**. |
| Open **Recover local changes** and export while offline | The export action has its own label and announces the download or empty-queue result. |
| Resolve conflicting notes | Each action identifies which version it keeps. Focus moves to the record heading after the conflict controls disappear. |
| Select Hindi and repeat the main actions | The interface labels are Hindi. The record's title, notes, and file names stay as entered. |

To stop the separate Compose project, run `docker compose -p vault-review down` and remove the temporary shell setting with `Remove-Item Env:VAULT_HOST_PORT`.

# Mirror pairing and Wi-Fi by QR code

How the phone app and the mirror work together. The API is described in `protocol.md` under "Who is connecting".

## The QR code

```json
{"v":1,"ssid":"Home Net","password":"...","code":"..."}
```

- `code` comes from `POST /api/mirrors/pairing-codes`, works once and expires after 10 minutes.
- Leave out `ssid` and `password` when the mirror is already on Wi-Fi. Leave out `code` to change only the Wi-Fi: the pairing stays.
- The app builds the QR itself. Never send the Wi-Fi password to the backend, store it or log it.
- Write characters outside ASCII as `\uXXXX`, so every reader understands the names.
- Show it large, black on white, with an empty border of 4 modules. In the phone apps, set the screen to full brightness while it is visible (a web page cannot do that) and keep the screen on.

## Add mirror

1. Ask for a code and show the QR.
2. Every 2 seconds call `POST /api/mirrors/pairing-codes/status` with the code.
   - `waiting`: keep showing it.
   - `expired`: get a new code and show that one.
   - `connected`: show the mirror and let the user name it with `PATCH /api/mirrors/{id}`.
3. The user takes a photo with the phone. The app saves it with `POST /api/scans` and `source=phone`. The mirror fetches the newest one from `GET /api/mirrors/me/photo`.

## Change Wi-Fi

Ask for the network name and password, then show the QR without `code`. The mirror looks for it when it is offline: say "Hey Noyela", or wait 2 minutes.

## On the mirror

| What happens | The mirror says |
| --- | --- |
| "Hey Noyela" while not paired, or removed from its account | `setup_start`: "Place the QR in your app in front of the mirror.", then it looks for the code for 2 minutes and goes back to standby |
| It was removed in the app. Checked at every start, whenever it goes back to standby, and at "Hey Noyela" | `pair_first`: "Please pair me with your app before using me." Its key and the photo are deleted from the Pi |
| A pairing code was read | `pairing`: "Pairing.", at once, so the phone can be put down |
| Done | `connected`: "Connected." |
| "Hey Noyela" without Wi-Fi | `offline_setup`: "I am offline. No Wi-Fi.", then it looks for a code for 2 minutes |
| The code is visible but too close or blurred | `move_back` |
| The Wi-Fi did not work; it went back to the old one | `wifi_failed` |
| The code is expired or already used | `code_expired` |

`./run.sh setup --dry-run` reads a code and shows what it would do without changing anything. The key is kept in `~/mirror/data/mirror.json` and the photo in `~/mirror/data/user.jpg`, both readable only by the mirror's user.

# eightsleep-tidbyt

Show a stock Eight Sleep Pod’s two thermal zones on a 64×32 Tidbyt or Tronbyt. When both zones turn off, the daemon removes its installation so the bedroom clock returns to its normal rotation.

## Get started

Use Node.js 22.9 or newer. The host needs internet access to Eight Sleep and access to the display’s API.

```sh
npm ci
npm test
npm run preview-mock -- unified-cool
install -m 600 examples/.env.example .env
```

Set `EIGHTSLEEP_EMAIL` and `EIGHTSLEEP_PASSWORD` in `.env`. Quote values containing a space or `#`. For publishing, add `TIDBYT_DEVICE_ID` and `TIDBYT_API_TOKEN`. All settings and defaults appear in [examples/.env.example](examples/.env.example).

| Command | Behavior |
| --- | --- |
| `npm run probe` | Print the sanitized account, device and per-side temperature responses, including the temperature HTTP status for each side. |
| `npm run preview -- [file.webp]` | Save a lossless 64×32 WebP. The default path is `frame.webp`. Standby prints a message, leaves any existing file in place and exits successfully. |
| `npm run preview-mock -- <scenario>` | Save a 640×320 nearest-neighbor PNG under `previews/`. Works offline. Choose `unified-cool`, `unified-heat`, `split-diff` or `split-one-off`. |
| `npm run push` | Publish once, or delete the installation when both sides are off. |
| `npm run watch` | Poll and log changes locally. |
| `npm start` | Poll and publish visible changes in order. |

## Reading the display

The large signed number is the requested Eight Sleep level, from −10 to +10. AT is the current temperature and SET is the target, both in whole °F. A question mark means the Pod omitted a reading. With an active Pod, amber means a positive thermal setting, cyan means a negative setting and mint means zero. The color stays the same when the bed reaches its target. If the Pod omits the target level, the display uses the difference between the reported temperatures when both are available.

With matching targets, the sides share a frame. Different current temperatures appear on separate L and R rows, and sides with different inferred modes get separate status badges. Different targets, an unknown target, or one inactive side produce separate panels. Inactive panels show a dim OFF.

## Cloud data and privacy

The client signs in with the OAuth password grant, holds the bearer token in memory, renews it before expiry and retries a rejected bearer once. Set `EIGHTSLEEP_CLIENT_ID` and `EIGHTSLEEP_CLIENT_SECRET` to override the public pyEight application defaults. The adapter uses the unofficial cloud endpoints used by pyEight. [pyEight](https://github.com/lukas-clarke/pyEight)

- Account and device data come from `client-api.8slp.net/v1`. Device selection prefers the account’s current device and falls back to its first listed device.
- Each distinct assigned user gets one read of `app-api.8slp.net/v1/users/{id}/temperature` per poll. `currentLevel` is the user’s target and `currentDeviceLevel` is the current level. In solo mode, both sides can share the same user ID. Each side then prefers its physical readings, including Kelvin activity, current level and target level. A state such as `smart:final` indicates an active schedule in its final stage. An inaccessible partner endpoint (403 or 404) falls back to device telemetry.
- The adapter prefers explicit °F or °C. When only levels exist it interpolates the pyEight calibration table within 55–110°F. For example, raw −77 maps to 64°F and −40 to 72°F. Temperatures inferred from levels are estimates. [Eight Sleep’s temperature scale](https://help.eightsleep.com/en_us/can-i-see-what-the-temperature-is-in-degrees-in-my-app-B1cCYLCpT)
- Polls run every 60 seconds by default. Each request has a 10-second deadline. `POLL_MS` and `TIMEOUT_MS` override those values. `EIGHTSLEEP_TIMEZONE` sets the IANA timezone for daemon and watch timestamps (default UTC).
- Probe shows recognized response branches and thermal telemetry, including known schedule stages and Kelvin activity. It masks private values, opaque map keys and unfamiliar fields. Probe output can include presence and sleep-stage telemetry. Watch and daemon logs omit these fields. Errors report the operation and HTTP status without echoing upstream bodies, URLs or credentials.
- A failed read or an unknown side power state leaves the last installation in place. An explicitly unassigned side can be shown as off. Successful standby deletion accepts HTTP 404. Explicit pushes always send an update. The daemon deduplicates rendered pixels and retries after uncertain delivery.
- The default installation ID is `eightsleep` with background publishing enabled. Give this daemon its own installation ID because standby deletes that installation. The push and delete endpoints are documented in the [Tidbyt API reference](https://api.tidbyt.com/swagger.json). A custom `TIDBYT_API_BASE` can point to a trusted Tronbyt endpoint. HTTPS is supported anywhere. Plain HTTP accepts private, loopback or link-local IPs, shared-address-space IPs, localhost and .local names. Use it only on a trusted network because it carries the display token in cleartext.

## systemd

The included unit runs as the dedicated `eightsleep-tidbyt` user from `/opt/eightsleep-tidbyt`. For a new installation, create that system user and a matching group, place the checkout at that path, and run `npm ci --omit=dev` there. Keep the program and dependencies root-owned and readable by the service. Install the configured environment file from a separate directory. Use a system-wide Node on the service PATH, outside home directories.

```sh
sudo install -m 640 -o root -g eightsleep-tidbyt .env /opt/eightsleep-tidbyt/.env
sudo install -m 644 eightsleep-tidbyt.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now eightsleep-tidbyt
journalctl -u eightsleep-tidbyt -f
```

The unit uses a read-only system filesystem, private temporary storage, a restricted device namespace and an empty capability set. SIGTERM and SIGINT cancel active requests and wake the polling timer.

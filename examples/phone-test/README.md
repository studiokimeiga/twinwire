# Phone test

Emulated phones don't switch from Wi-Fi to mobile data or sleep in a pocket. This page does the measuring while you do
that with a real one. Allow ten minutes per phone. Each step ends in pass or FAIL:

- the same player came back, and play was normal again within 30 seconds;
- no reliable event was lost or repeated, in either direction.

It also reports the longest silence, how old the states were, the transport, and whether the phone reloaded the page.

## Run it

~~~sh
npm ci && npm run build
npm run phone-test          # http://127.0.0.1:8791
~~~

The phone needs an address that works on Wi-Fi **and** on mobile data. Pick one:

- **Quickest, WebSocket only.** In a second terminal run `cloudflared tunnel --url http://127.0.0.1:8791`
  ([install](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/downloads/), no account
  needed) and open the `https://….trycloudflare.com` address it prints. Anyone with the address can open the page
  while it runs.
- **With WebRTC.** On a server with a public address, behind HTTPS:
  `RTC=1 RTC_PUBLIC_IP=203.0.113.7 ORIGINS=https://phone.example.com npm run phone-test`, with UDP 8792 open.

`HOST=0.0.0.0` and your computer's address also work on the same Wi-Fi, but then skip the mobile data steps.

## Which phones

At least one iPhone (Safari) and one Android phone (Chrome), each once over WebRTC and once with `?rtc=0` in the address.
Turn low power mode off for one run and on for another if you can: it changes how fast a locked phone sleeps.

Follow the page, then press **Copy the report** and paste it into an issue or a pull request. A FAIL is as useful as a
pass.

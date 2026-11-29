# Dynamic navigation — ChatGPT preview

This branch is a local-only experiment. Do not merge as-is: the explicit PREVIEW safety flag in app.js disables shared cloud sync. No family code is needed; import a private trip JSON directly from your device. No trip JSON is committed here.

## Run locally
Download this branch ZIP, extract it, open a terminal in the extracted directory and run:
```sh
python3 -m http.server 8765 --bind 127.0.0.1
```
Open http://localhost:8765 in a browser and select the trip JSON. Do not use file://. The production website is unchanged.

## Manual scenario
1. Import hokkaido-trip-2026-11-28.json; open settings, set simulation to 2027-01-18 08:55 JST.
2. Expand C01A (Vessel baggage drop), choose 設定導航時間. Input 9 / 8 / 7 minutes (base walk / required service / buffer). 9 is user-reported Google Maps; other values are provisional.
3. Expand C02 (Vessel to 美月櫻); enter a hypothetical 9 / 5 / 6 for testing only. Replace the hypothetical estimate with a measured route in actual use.
4. Expand C01; select 已完成這一段. At 08:55 the recommended departure is 09:16 (21 minutes available), absent clock drift.
5. Set simulation to 09:20, mark C01A as completed. The next step is C02; recommended departure 09:40, latest without additional buffer 09:46. At 09:20 there are 20 minutes available.
6. Try 再待15分/再待30分, observe warning; reset progress via 恢復依時鐘判斷.
7. Turn off network and confirm manual route data is still available after reopening; check existing itinerary, map and Japanese labels.

## Scope / limitations
- No automatic route API or live ETA yet. Google Maps is opened externally; the user enters values. Unknown move legs use planned durations and are labeled as such. All route overrides and progress are device-local, not exported or synchronized.
- Existing fixed anchors remain in effect, including replaceable scheduled trains. User must confirm actual progress; manual overrides persist until reset or changed. No GPS-based arrival inference.
- No automatic new deployment or production cloud writes. Use a separate origin/port. Before merge, review safety gate, export/sync strategy, all regression tests, and browser/PWA integration.
- Node regression check: node tests/chatgpt-navigation-preview.test.js

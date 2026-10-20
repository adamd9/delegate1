---
title: Voice (browser)
parent: Features
nav_order: 2
nav_exclude: true
---

# Voice (browser)

{: .note }
> **Beta feature.** Browser voice works well but is a secondary option — most people will use the [phone integration](../phone/) for voice conversations. This page is here for those who want to try it.

Talk to your delegate out loud — right in your browser. No phone needed, no extra apps to install. Click the microphone button and have a real spoken conversation in real time.

![Voice page](../assets/screenshots/voice.png)

## How to use it

1. Click **Voice (browser)** in the sidebar menu.
2. Click the **microphone button** to start a session.
3. Start talking. Your delegate will listen and respond with speech.
4. Click the button again to end the session.

That's it. The conversation works just like talking to another person.

## Interrupting mid-sentence (barge-in)

You don't have to wait for your delegate to finish speaking before you talk. If you want to jump in, just start talking — your delegate will stop what it's saying and listen to you immediately. This makes the conversation feel natural rather than taking rigid turns.

## Voice presets

You can customise the voice your delegate speaks with — things like which voice character is used, speaking speed, and the underlying model. These are managed as **voice presets** in your settings.

## Browser voice vs. phone

| | Browser voice | Phone |
|---|---|---|
| **Setup** | None — works in any browser tab | Requires a phone number to be configured |
| **Cost** | Free | Depends on your phone plan / Twilio usage |
| **Best for** | Quick conversations at your desk | Talking while away from your computer |

Both options give you the same delegate and the same conversation — it's just a question of which device is more convenient at the time.

## Testing / simple version

`/voice-direct.html` is a stripped-down version of the voice interface that's useful for quickly checking that the microphone and audio connection are working.

![Voice direct page](../assets/screenshots/voice-direct.png)

## Experimental GPT-Live switch

Realtime remains the default. To trial the separate Live API:

1. Open **Settings > Voice Settings** and enable **Experimental GPT-Live (browser)**.
2. Choose a **GPT-Live Voice** (default `marin`) and, if needed, a **GPT-Live Backend Model**. The backend defaults to the base text model, currently `gpt-5-mini`, and must support Live Responses delegation in your OpenAI project.
3. Save, then connect or reconnect at `/voice-direct.html`. The status shows the selected provider and model after OpenAI accepts the session.
4. To roll back, disable the switch, save, and reconnect. Existing sessions do not change provider mid-call.

The persistent browser configuration key is `BROWSER_LIVE_ENABLED` (default `false`). Phone calls have an independent **Experimental GPT-Live (phone calls)** switch, `PHONE_LIVE_ENABLED` (also default `false`); see [Phone](./phone.md). Both use the same Live adapter, voice, and backend settings. Each channel uses `REALTIME_MODEL` when its Live switch is off. The `/api/session` token endpoint remains Realtime-only.

This experiment uses the documented API identifier **`gpt-live-1`**, not an unverified `gpt-live-1.1` identifier. The October 15, 2026 ChatGPT Live 1.1 announcement does not by itself confirm a separately selectable API version. Check [OpenAI's Live model documentation](https://developers.openai.com/api/docs/models/gpt-live-1) for availability.

Live handles full-duplex speech; a delegated Responses model selects the existing policy-allowed agent tools. Tool implementations, confirmation rules, the durable timeline, and cross-channel continuity are retained. Realtime VAD settings, periodic session recycling, voice speed, and hold music are not applied to Live. Live manages its own turn-taking and long-session context; memory retrieval is supplied through Live context updates.

Transcripts have no API turn-completed signal. The app retains original fragments and their session-relative timestamps in the ledger, and groups each speaker's text into display segments after a short gap. These segments are not guaranteed to be complete turns or proof that every word was played.

Live voice costs **$0.05 per minute ($3/hour)** at the currently documented rate, **plus backend model and tool usage**. Duration snapshots are cumulative, not additive. The app records them separately from backend tokens and waits for `session.closed` on disconnect, with a bounded finalization timeout. Access/configuration failures are shown explicitly; there is no automatic fallback to Realtime.

Protocol regression tests: `npm run test:live`. These use local mock WebSockets, not paid OpenAI calls. Before enabling broadly, test real microphone playback, interruptions, tool actions, reconnection continuity, and costs with an API-enabled project.

---

## Technical details

- Audio path: browser mic → PCM16 24 kHz → `/browser-call` WebSocket → OpenAI Realtime API → PCM16 frames back → Web Audio API playback.
- Barge-in: interruption is handled natively by Realtime API turn detection (`interrupt_response: true`). The server flushes downstream buffers and suppresses stale deltas during interruption handling. Implementation: `src/session/browserCall.ts`, shared pipeline in `src/voice/`.
- Voice presets stored in `runtime-data/voice-presets/`; defaults from `REALTIME_VOICE`, `DELEGATE_VOICE_SPEED`, and base agent voice config.
- Voice pipeline tests: `npm run test:voice` (`src/voice/voicePipeline.test.ts`). End-to-end flows covered by `npm run test:e2e`.
- See also: [Phone (Twilio)](../phone/) — same Realtime API plumbing, different audio codec (G.711 µ-law).

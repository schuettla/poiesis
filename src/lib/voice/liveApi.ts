// The real live voice session, as `VoiceSession` wants it. Its own file because the voice control
// bar uses it too, and the bar must not load the chat store.

import * as api from "../api";
import type { VoiceApi } from "./session";

export const liveApi: VoiceApi = {
  start: (onEvent) => api.voiceStart(onEvent),
  stop: () => api.voiceStop(),
  push: (counter, pcm) => api.voicePushAudio(counter, pcm),
  assistant: (state, generation) => api.voiceAssistant(state, generation),
  speak: (generation, text, done, opts) => api.voiceSpeak(generation, text, done, opts),
  cancel: (generation) => api.voiceCancelSpeech(generation),
};

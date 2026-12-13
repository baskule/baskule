import { useLayoutEffect } from "react";
import { expect, it, vi } from "vite-plus/test";
import * as Option from "effect/Option";
import {
  DEFAULT_CLIENT_SETTINGS,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
} from "@t3tools/contracts";
import { act, render } from "../../test/render";
import { useEnvironmentSpeechInput } from "./useEnvironmentSpeechInput";

const harness = vi.hoisted(() => ({
  voice: undefined as unknown as ReturnType<typeof useEnvironmentSpeechInput>,
  prepared: { environmentId: "space" },
  me: { voiceInput: true, user: { id: "alice" } },
  draft: "Draft",
  committed: vi.fn(),
  submitted: vi.fn(),
  stopped: vi.fn(),
  hosted: false,
  getMicrophoneId: (): string => "unset",
  recordingFull: (): void => {},
  transcript: undefined as Promise<string> | undefined,
  accountListeners: new Set<() => void>(),
}));
vi.mock("../baskule/flags", async (original) => ({
  ...(await original<typeof import("../baskule/flags")>()),
  BASKULE_HOSTED: true,
}));
vi.mock("../baskule/session", () => ({
  useBaskuleMe: () => harness.me,
  readBaskuleMe: () => harness.me,
  subscribeBaskuleMe: (listener: () => void) => {
    harness.accountListeners.add(listener);
    return () => harness.accountListeners.delete(listener);
  },
}));
vi.mock("../state/session", () => ({
  useEnvironmentScope: () => true,
  usePreparedConnection: () => Option.some(harness.prepared),
}));
vi.mock("../state/environments", () => ({
  usePrimaryEnvironmentId: () => "space",
  useEnvironment: () => ({
    environmentId: "space",
    label: "Space",
    serverConfig: { environment: { capabilities: {} } },
  }),
}));
vi.mock("../hooks/useSettings", () => ({
  updateClientSettings: vi.fn(),
  isClientSettingsHydrated: () => true,
  useClientSettingsHydrated: () => true,
  getClientSettings: () => DEFAULT_CLIENT_SETTINGS,
  // A device id saved by an earlier build must not reach getUserMedia.
  useClientSettings: () => ({ ...DEFAULT_CLIENT_SETTINGS, voiceMicrophone: "stale-device" }),
  useEnvironmentSettings: (
    _id: string,
    select: (settings: typeof DEFAULT_SERVER_SETTINGS) => unknown,
  ) => select(DEFAULT_SERVER_SETTINGS),
}));
vi.mock("../components/ui/toast", () => ({ toastManager: { add: vi.fn() } }));
vi.mock("./voiceConsent", () => ({
  useAudioChoice: () => null,
  readCleanupGrant: () => null,
  bindAudioGrant: () => () => false,
}));
vi.mock("./runEnvironmentSpeech", () => ({
  runEnvironmentSpeech: vi.fn(() => {
    throw new Error("Hosted dictation must use the Baskule endpoint");
  }),
}));
vi.mock("./browserVoiceInput", () => ({
  createBrowserVoiceInputPlatform: (input: {
    hosted: boolean;
    getMicrophoneId: () => string;
    onRecordingFull: () => void;
  }) => {
    harness.recordingFull = input.onRecordingFull;
    harness.hosted = input.hosted;
    harness.getMicrophoneId = input.getMicrophoneId;
    return {
      recorder: {
        uri: "blob:recording",
        prepareToRecordAsync: async () => {},
        record() {},
        stop: async () => {
          harness.stopped();
        },
      },
      transcriber: {
        prepare: async () => ({
          locale: "en",
          transcribe: async () => harness.transcript ?? "dictated",
        }),
      },
      cancelRecording() {},
      deleteRecording() {},
    };
  },
}));

function Composer({ chat }: { chat: string }) {
  const voice = useEnvironmentSpeechInput({
    environmentId: EnvironmentId.make("space"),
    ownerKey: chat,

    readDraft: () => ({
      text: harness.draft,
      selection: { start: harness.draft.length, end: harness.draft.length },
    }),
    commitDraft: (text, selection) => {
      harness.draft = text;
      harness.committed(text, selection);
    },
  });
  useLayoutEffect(() => {
    harness.voice = voice;
  });
  return null;
}

function setup() {
  harness.draft = "Draft";
  harness.me = { voiceInput: true, user: { id: "alice" } };
  harness.committed.mockClear();
  harness.submitted.mockClear();
  harness.stopped.mockClear();
  let resolve!: (text: string) => void;
  harness.transcript = new Promise<string>((complete) => {
    resolve = complete;
  });
  return { resolve };
}

it("finishes hosted dictation before sending and sends once after the transcript commits", async () => {
  const pending = setup();
  await using _screen = await render(<Composer chat="one" />);
  await act(() => harness.voice.start());
  expect(harness.hosted).toBe(true);
  expect(harness.getMicrophoneId()).toBe("");
  expect(harness.voice.state.phase).toBe("recording");
  await act(() => {
    harness.voice.submitAfterDictation(harness.submitted);
  });
  expect(harness.stopped).toHaveBeenCalledOnce();
  expect(harness.submitted).not.toHaveBeenCalled();
  await act(() => {
    pending.resolve("dictated");
  });
  await vi.waitFor(() => expect(harness.submitted).toHaveBeenCalledOnce());
  expect(harness.submitted).toHaveBeenCalledWith(harness.draft);
  expect(harness.draft).toContain("dictated");
  expect(harness.committed).toHaveBeenCalledOnce();
});

it.each(["cancel", "chat switch", "account switch"])(
  "discards a late hosted transcript and queued send after %s",
  async (action) => {
    const pending = setup();
    await using screen = await render(<Composer chat="one" />);
    await act(() => harness.voice.start());
    await act(() => {
      harness.voice.submitAfterDictation(harness.submitted);
    });
    if (action === "cancel") await act(() => harness.voice.cancel());
    else if (action === "chat switch") await screen.rerender(<Composer chat="two" />);
    else
      await act(() => {
        harness.me = { voiceInput: true, user: { id: "bob" } };
        for (const listener of harness.accountListeners) listener();
      });
    await act(() => {
      pending.resolve("late transcript");
    });
    expect(harness.committed).not.toHaveBeenCalled();
    expect(harness.submitted).not.toHaveBeenCalled();
    expect(harness.draft).toBe("Draft");
  },
);

it("stops a hosted recording that fills one request and keeps what was said", async () => {
  const pending = setup();
  await using _screen = await render(<Composer chat="one" />);
  await act(() => harness.voice.start());
  await act(() => harness.recordingFull());
  expect(harness.stopped).toHaveBeenCalledOnce();
  await act(() => {
    pending.resolve("a long dictation");
  });
  await vi.waitFor(() => expect(harness.draft).toContain("a long dictation"));
});

import { useAtomValue } from "@effect/atom-react";
import {
  cancelEnvironmentSpeechModelDownload,
  downloadEnvironmentSpeechModel,
  getEnvironmentSpeechModels,
  getEnvironmentSpeechStatus,
  getSpeechModelDownloadOutcome,
  prewarmEnvironmentSpeech,
  selectEnvironmentSpeechModel,
  voiceInputBlocksSubmission,
} from "@t3tools/client-runtime/voice-input";
import type {
  EnvironmentPresentation as BaseEnvironmentPresentation,
  PreparedConnection,
} from "@t3tools/client-runtime/connection";
import { AuthOrchestrationOperateScope, CLOUD_SPEECH_LABELS } from "@t3tools/contracts";
import type {
  EnvironmentId,
  EnvironmentSpeechModel,
  EnvironmentSpeechStatus,
  ProjectId,
  SpeechBenchmarkTier,
} from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { chooseSetupSpeechModel } from "@t3tools/shared/speech";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";
import { useMessages, msg, useGT } from "gt-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";

import { useStableCallback } from "~/hooks/useStableCallback";
import { toastManager } from "../components/ui/toast";

import {
  getClientSettings,
  readEnvironmentSettings,
  useClientSettingsHydrated,
} from "../hooks/useSettings";
import { usePrimaryEnvironmentId } from "../state/environments";
import { BASKULE_HOSTED } from "../baskule/flags";
import { useBaskuleMe } from "../baskule/session";
import { environmentPresentations } from "../state/presentation";
import { useEnvironmentScope, usePreparedConnection } from "../state/session";
import { preferredSpeechLanguages } from "./preferredSpeechLanguages";
import { runEnvironmentSpeech } from "./runEnvironmentSpeech";
import { bindAudioGrant, useAudioChoice } from "./voiceConsent";
import {
  IDLE_VOICE_STATE,
  presentVoiceOwner,
  useRetainedVoiceInputSession,
  useVoiceInputSessionActivity,
  useVoiceInputSessionSnapshot,
  type VoiceInputSessionActivity,
  type VoiceInputTarget,
} from "./voiceInputSession";

const NULL_PRESENTATION_ATOM = Atom.make<BaseEnvironmentPresentation | null>(null);

const INITIAL_SETUP = {
  open: false,
  step: 0,
  model: null as EnvironmentSpeechModel | null,
  language: null as string | null,
  downloading: false,
  catalogFailed: false,
  error: null as string | null,
};

// Every mounted editor shares one status probe per destination; starting a recording refreshes it.
const statusProbes = new WeakMap<PreparedConnection, Promise<EnvironmentSpeechStatus>>();
function probeSpeechStatus(prepared: PreparedConnection, refresh = false) {
  const cached = refresh ? undefined : statusProbes.get(prepared);
  if (cached) return cached;
  const probe = runEnvironmentSpeech(getEnvironmentSpeechStatus(prepared));
  statusProbes.set(prepared, probe);
  probe.catch(() => {
    if (statusProbes.get(prepared) === probe) statusProbes.delete(prepared);
  });
  return probe;
}

type DraftInput = {
  readonly text: string;
  readonly selection: { readonly start: number; readonly end: number };
};

export type VoiceInputPersistentDraft = {
  readonly readStoredText: () => string | null;
  readonly commitStoredText: (text: string) => void;
  readonly open: () => void;
};

type HookInput = {
  /** The draft's own environment. Optional transcript cleanup runs there, never on the audio destination. */
  readonly environmentId: EnvironmentId;
  /** The draft's project: its vocabulary on that environment and its name become recognition hints. */
  readonly projectId?: ProjectId | null | undefined;
  readonly projectName?: string | null | undefined;
  readonly ownerKey: string;
  readonly disabled?: boolean | undefined;
  /** False for editors that do not show live text, sparing them its updates and the stream's partial text. */
  readonly readsActivity?: boolean | undefined;
  readonly allowDraftEdits?: boolean;
  /** True for editors that draw the microphone level from this hook; each level re-renders them. */
  readonly readsLevel?: boolean | undefined;
  /** False keeps the transcript off the cleanup provider even when cleanup is on; the model test uses it. */
  readonly cleanup?: boolean | undefined;
  readonly waitForDraft?: VoiceInputTarget["waitForDraft"];
  readonly waitForSubmission?: VoiceInputTarget["waitForSubmission"];
  readonly readDraft: () => DraftInput;
  readonly commitDraft: (
    text: string,
    selection: { readonly start: number; readonly end: number },
  ) => void;
  /** Names the draft in the indicator shown while a recording's editor is off screen. */
  readonly label?: string | null | undefined;
  /** False while the editor stays mounted out of sight, so the indicator still shows. */
  readonly presented?: boolean | undefined;
  /**
   * A draft that is stored outside its editor keeps recording when the editor shows another
   * owner or unmounts; the transcript lands in the stored draft instead.
   */
  readonly persistentDraft?: VoiceInputPersistentDraft | undefined;
};

/**
 * Microphone audio leaves this device only for the environment the person chose in
 * Voice settings. Nothing is inferred from the primary or the draft's environment, and
 * the recording is abandoned the moment that choice changes or its connection drops.
 */
export function useVoiceTranscriptionDestination(draftEnvironmentId?: EnvironmentId) {
  const me = useBaskuleMe();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const gt = useGT();
  const hydrated = useClientSettingsHydrated();
  const choice = useAudioChoice();
  const grant = choice === "off" ? null : choice;
  const environmentId = BASKULE_HOSTED
    ? (draftEnvironmentId ?? primaryEnvironmentId)
    : hydrated && grant && grant.destination.kind !== "device"
      ? grant.destination.environmentId
      : null;
  const environmentPresentationAtom =
    environmentId === null
      ? NULL_PRESENTATION_ATOM
      : environmentPresentations.presentationAtom(environmentId);
  const environmentLabel = useAtomValue(
    environmentPresentationAtom,
    (presentation) => presentation?.entry.target.label ?? null,
  );
  const connection = Option.getOrNull(usePreparedConnection(environmentId));
  const canDictate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const cloud = grant?.destination.kind === "cloud" ? grant.destination : undefined;
  const provider = cloud?.provider;
  const model = cloud?.provider === "openrouter" ? cloud.model : undefined;
  const supported = useAtomValue(
    environmentPresentationAtom,
    (presentation) =>
      presentation?.serverConfig?.environment.capabilities[
        provider ? "cloudVoiceTranscription" : "voiceTranscription"
      ] === true,
  );
  if (BASKULE_HOSTED) {
    return {
      environmentId,
      cloudProvider: undefined,
      cloudModel: undefined,
      grantId: me?.voiceInput ? me.user.id : null,
      label: environmentLabel,
      prepared: me?.voiceInput && canDictate ? connection : null,
    };
  }
  return {
    environmentId,
    ...(provider ? { cloudProvider: provider } : {}),
    ...(model ? { cloudModel: model } : {}),
    grantId: grant?.id ?? null,
    label:
      provider && environmentLabel !== null
        ? gt`${{ provider: CLOUD_SPEECH_LABELS[provider] }} via ${{ environment: environmentLabel }}`
        : environmentLabel,
    prepared: supported && canDictate ? connection : null,
  };
}

const selectPreview = (activity: VoiceInputSessionActivity) => activity.preview;
const selectLevel = (activity: VoiceInputSessionActivity) => activity.level;

export function useEnvironmentSpeechInput(input: HookInput) {
  const m = useStableCallback(useMessages());
  const destination = useVoiceTranscriptionDestination(input.environmentId);
  const prepared = destination.prepared;
  const grantId = destination.grantId;
  const cloudProvider = destination.cloudProvider;
  const cloudModel = destination.cloudModel;
  const draftSupportsCleanup = useAtomValue(
    environmentPresentations.presentationAtom(input.environmentId),
    (presentation) => {
      const capabilities = presentation?.serverConfig?.environment.capabilities;
      return Boolean(capabilities?.voiceTranscription || capabilities?.cloudVoiceTranscription);
    },
  );
  const originatingConnection = Option.getOrNull(usePreparedConnection(input.environmentId));
  const canCleanUp = useEnvironmentScope(input.environmentId, AuthOrchestrationOperateScope);
  const cleanupPrepared =
    !BASKULE_HOSTED && canCleanUp && draftSupportsCleanup ? originatingConnection : null;
  const [status, setStatus] = useState<{
    readonly prepared: PreparedConnection;
    readonly value: EnvironmentSpeechStatus | null;
  } | null>(null);
  const [setup, setSetup] = useState(INITIAL_SETUP);
  const [previousDestination, setPreviousDestination] = useState({ prepared, grantId });
  const [previousOwner, setPreviousOwner] = useState({
    key: input.ownerKey,
    disabled: input.disabled,
  });
  if (previousDestination.prepared !== prepared || previousDestination.grantId !== grantId) {
    setPreviousDestination({ prepared, grantId });
    setSetup(INITIAL_SETUP);
  }
  if (previousOwner.key !== input.ownerKey || previousOwner.disabled !== input.disabled) {
    setPreviousOwner({ key: input.ownerKey, disabled: input.disabled });
    setSetup(INITIAL_SETUP);
  }

  const session = useRetainedVoiceInputSession({
    prepared,
    grantId,
    cloudProvider,
    cloudModel,
  });
  const snapshot = useVoiceInputSessionSnapshot(session);
  const owns = snapshot.target?.ownerKey === input.ownerKey;
  const preview = useVoiceInputSessionActivity(
    input.readsActivity === false ? null : session,
    input.ownerKey,
    selectPreview,
  );
  const level = useVoiceInputSessionActivity(
    input.readsLevel ? session : null,
    input.ownerKey,
    selectLevel,
  );
  const state = owns ? snapshot.state : IDLE_VOICE_STATE;
  // One microphone: another draft's recording leaves this editor without voice input until it ends.
  const busyElsewhere = !owns && voiceInputBlocksSubmission(snapshot.state);

  const startRequestRef = useRef(0);
  const latest = { input, cleanupPrepared, session };
  const latestRef = useRef(latest);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes committed props before an async completion can read them through the session
  useLayoutEffect(() => {
    latestRef.current = latest;
  });
  const mountedRef = useRef(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- invalidate setup requests when their transcription destination changes or the editor unmounts
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      startRequestRef.current += 1;
    };
  }, [session]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- release a recording that cannot outlive its editor, even when it belongs to a previous destination
  useEffect(() => () => session?.ownerChanged(latestRef.current.input.ownerKey), [session]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells the global indicator this draft is on screen
  useEffect(
    () => (input.presented === false ? undefined : presentVoiceOwner(input.ownerKey)),
    [input.ownerKey, input.presented],
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- probes the chosen environment's speech status once its connection is available
  useEffect(() => {
    if (!prepared || cloudProvider || BASKULE_HOSTED) return;
    let disposed = false;
    void probeSpeechStatus(prepared)
      .then((value) => {
        if (!disposed) setStatus({ prepared, value });
      })
      .catch(() => {
        if (!disposed) setStatus({ prepared, value: null });
      });
    return () => {
      disposed = true;
    };
  }, [prepared, cloudProvider]);
  const currentStatus = !cloudProvider && status?.prepared === prepared ? status.value : null;
  const setupModelId = setup.model?.id;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- polls download progress while the setup dialog owns an active model download
  useEffect(() => {
    if (!setup.open || !setup.downloading || !prepared || !setupModelId) return;
    let disposed = false;
    let refreshing = false;
    const timer = window.setInterval(() => {
      if (refreshing) return;
      refreshing = true;
      void runEnvironmentSpeech(getEnvironmentSpeechModels(prepared))
        .then((result) => {
          if (disposed) return;
          const model = result.models.find((candidate) => candidate.id === setupModelId) ?? null;
          if (model)
            setSetup((current) => ({
              ...current,
              model: { ...model, recommended: current.model?.recommended ?? false },
            }));
        })
        .catch(() => undefined)
        .finally(() => {
          refreshing = false;
        });
    }, 1_000);
    return () => {
      disposed = true;
      window.clearInterval(timer);
    };
  }, [prepared, setup.downloading, setup.open, setupModelId]);

  const previousOwnerRef = useRef(input.ownerKey);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- abandons a recording that cannot outlive its editor when the draft's owner changes
  useEffect(() => {
    const previous = previousOwnerRef.current;
    if (previous === input.ownerKey && !input.disabled) return;
    previousOwnerRef.current = input.ownerKey;
    startRequestRef.current += 1;
    if (previous !== input.ownerKey) session?.ownerChanged(previous);
    else if (session?.ownerKey === input.ownerKey) session.cancel();
  }, [input.ownerKey, input.disabled, session]);

  const submitAfterDictation = useStableCallback((submit: (text: string) => void) => {
    if (latestRef.current.input.disabled || state.phase === "preparing") return;
    if (!session || !voiceInputBlocksSubmission(state)) {
      submit(latestRef.current.input.readDraft().text);
      return;
    }
    session.queueSubmission(latestRef.current.input.ownerKey, submit);
  });

  const createTarget = useStableCallback((): VoiceInputTarget => {
    const owner = latestRef.current.input.ownerKey;
    const readContext = () => {
      const current = latestRef.current;
      return {
        environmentId: current.input.environmentId,
        projectName: current.input.projectName ?? null,
        projectWords: resolveProjectSettings(
          readEnvironmentSettings(current.input.environmentId),
          current.input.projectId ?? null,
        ).settings.speechProjectCustomWords,
        clientSettings: getClientSettings(),
        cleanup: !BASKULE_HOSTED && current.input.cleanup !== false,
        cleanupPrepared: current.cleanupPrepared,
        partialText: current.input.readsActivity !== false,
      };
    };
    // Once this editor shows another draft, its environment and cleanup must not see this one.
    const startContext = readContext();
    const persistent = latestRef.current.input.persistentDraft ?? null;
    // While this editor shows the owner, the live editor is the draft; otherwise the stored one.
    const live = () => mountedRef.current && latestRef.current.input.ownerKey === owner;
    return {
      ownerKey: owner,
      label: latestRef.current.input.label ?? null,
      persistent: persistent !== null,
      open: persistent?.open ?? null,
      waitForSubmission: latestRef.current.input.waitForSubmission,
      waitForDraft: (signal) =>
        live() ? latestRef.current.input.waitForDraft?.(signal) : undefined,
      readDraft: () => {
        if (live()) return latestRef.current.input.readDraft();
        const text = persistent?.readStoredText();
        return text == null ? null : { text, selection: { start: text.length, end: text.length } };
      },
      commitDraft: (text, selection) => {
        if (!live()) {
          persistent?.commitStoredText(text);
          return;
        }
        if (latestRef.current.input.disabled) return;
        latestRef.current.input.commitDraft(text, selection);
      },
      readContext: () => (live() ? readContext() : startContext),
    };
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a remounted editor takes over its draft's running recording so a queued Send still sees the transcript
  useEffect(() => {
    if (session?.ownerKey === input.ownerKey && voiceInputBlocksSubmission(session.state))
      session.adopt(createTarget());
  }, [session, input.ownerKey, createTarget]);
  const downloadSetupModel = useStableCallback(async () => {
    const modelId = setupModelId;
    if (!prepared || !modelId || setup.downloading) return;
    const request = ++startRequestRef.current;
    setSetup((current) => ({ ...current, downloading: true, error: null }));
    try {
      const downloaded = await runEnvironmentSpeech(
        downloadEnvironmentSpeechModel(prepared, modelId),
      );
      if (request !== startRequestRef.current) return;
      const outcome = getSpeechModelDownloadOutcome(downloaded, modelId);
      if (outcome === "needs-selection") {
        try {
          await runEnvironmentSpeech(selectEnvironmentSpeechModel(prepared, modelId));
        } catch {
          if (request !== startRequestRef.current) return;
          setSetup((current) => ({
            ...current,
            downloading: false,
            error: m(
              msg("The model downloaded, but this environment could not select it. Try again."),
            ),
          }));
          return;
        }
      }
      if (request !== startRequestRef.current) return;
      const next = await probeSpeechStatus(prepared, true);
      if (request !== startRequestRef.current) return;
      setStatus({ prepared, value: next });
      const ready =
        outcome !== "incomplete" &&
        next.supported &&
        next.modelId === modelId &&
        next.state !== "missing-model";
      setSetup((current) => ({
        ...current,
        downloading: false,
        step: ready ? 1 : current.step,
        error: ready ? null : m(msg("The model is not ready. Try downloading it again.")),
      }));
    } catch {
      if (request !== startRequestRef.current) return;
      setSetup((current) => ({
        ...current,
        downloading: false,
        error: m(
          msg("Could not download the model. Check this environment's connection and try again."),
        ),
      }));
    }
  });

  const cancelSetupDownload = useStableCallback(async () => {
    if (!prepared || !setupModelId) return;
    startRequestRef.current += 1;
    setSetup((current) => ({ ...current, open: false, downloading: false }));
    try {
      await runEnvironmentSpeech(cancelEnvironmentSpeechModelDownload(prepared, setupModelId));
    } catch (error) {
      setSetup((current) => ({
        ...current,
        error: error instanceof Error ? error.message : String(error),
      }));
    }
  });

  const loadSetupCatalog = useStableCallback(
    async (
      connection: PreparedConnection,
      selectedModelId: string,
      benchmarkTier: SpeechBenchmarkTier,
      request: number,
    ) => {
      setSetup({ ...INITIAL_SETUP, open: true });
      const catalog = await runEnvironmentSpeech(
        getEnvironmentSpeechModels(connection, true),
      ).catch(() => null);
      if (request !== startRequestRef.current) return;
      const choice = chooseSetupSpeechModel(catalog?.models ?? [], {
        selectedModelId,
        intent: getClientSettings().speechLanguage,
        preferred: preferredSpeechLanguages(),
        benchmarkTier,
      });
      setSetup((current) => ({
        ...current,
        model: choice ? { ...choice.model, recommended: choice.recommended } : null,
        language: choice?.language ?? null,
        catalogFailed: catalog === null,
        error: choice
          ? null
          : catalog
            ? m(
                msg(
                  "No model matches your language. Choose a model or change the language in Voice settings.",
                ),
              )
            : m(msg("Could not load transcription models. Check the connection and try again.")),
      }));
    },
  );

  const start = useStableCallback(async () => {
    if (latestRef.current.input.disabled || (session && voiceInputBlocksSubmission(session.state)))
      return;
    if (setup.downloading) {
      setSetup((current) => ({ ...current, open: true }));
      return;
    }
    if (!grantId || !session || !prepared) return;
    const request = ++startRequestRef.current;
    const owner = latestRef.current.input.ownerKey;
    if (cloudProvider || BASKULE_HOSTED) {
      await session.start(createTarget());
      return;
    }
    setSetup(INITIAL_SETUP);
    const stillCurrent = () =>
      request === startRequestRef.current &&
      latestRef.current.session === session &&
      latestRef.current.input.ownerKey === owner &&
      !latestRef.current.input.disabled;
    const handleStatus = async (latestStatus: EnvironmentSpeechStatus) => {
      if (!stillCurrent()) return;
      setStatus({ prepared, value: latestStatus });
      if (!latestStatus.supported) {
        session.cancel();
        toastManager.add({
          type: "error",
          title: m(msg("Voice input is not available")),
          description: latestStatus.reason,
        });
      } else if (latestStatus.state === "missing-model") {
        session.cancel();
        await loadSetupCatalog(prepared, latestStatus.modelId, latestStatus.benchmarkTier, request);
      }
    };

    if (currentStatus?.supported && currentStatus.state === "missing-model") {
      // Setup must remain usable without opening the microphone.
      const target = session.getSnapshot().target;
      const probeCurrent = () => stillCurrent() && session.getSnapshot().target === target;
      const latestStatus = await probeSpeechStatus(prepared, true).catch((error: unknown) => {
        if (probeCurrent()) {
          toastManager.add({
            type: "error",
            title: m(msg("Could not start voice input")),
            description: error instanceof Error ? error.message : String(error),
          });
        }
        return null;
      });
      if (!probeCurrent() || !latestStatus) return;
      await handleStatus(latestStatus);
      if (!latestStatus.supported || latestStatus.state === "missing-model" || !probeCurrent())
        return;
    }

    await session.start(createTarget(), (latestStatus) => void handleStatus(latestStatus));
  });

  const destinationReady =
    grantId !== null &&
    prepared !== null &&
    (BASKULE_HOSTED ||
      cloudProvider !== undefined ||
      (status?.prepared === prepared && status.value?.supported !== false));
  return {
    available:
      destinationReady &&
      !busyElsewhere &&
      typeof navigator !== "undefined" &&
      Boolean(navigator.mediaDevices?.getUserMedia) &&
      typeof AudioWorkletNode !== "undefined",
    status: currentStatus,
    transcriptionEnvironmentId: destination.environmentId,
    transcriptionEnvironmentLabel: destination.label,
    setup: {
      ...setup,
      setOpen: (open: boolean) => setSetup((current) => ({ ...current, open })),
      retryCatalog:
        setup.open && setup.catalogFailed && prepared && currentStatus?.supported
          ? () =>
              loadSetupCatalog(
                prepared,
                currentStatus.modelId,
                currentStatus.benchmarkTier,
                ++startRequestRef.current,
              )
          : null,
      download: downloadSetupModel,
      cancelDownload: cancelSetupDownload,
      startRecording: async () => {
        setSetup((current) => ({ ...current, open: false }));
        await start();
      },
    },
    state,
    preview: state.phase === "recording" || state.phase === "transcribing" ? preview : null,
    level,
    recordingStartedAt: owns ? snapshot.recordingStartedAt : null,
    draftHadText: owns && snapshot.draftHadText,
    preparing: state.phase === "preparing",
    busyElsewhere,
    blocksSubmission: voiceInputBlocksSubmission(state),
    freezesEditor:
      voiceInputBlocksSubmission(state) && (!input.allowDraftEdits || snapshot.sendPending),
    start,
    prewarm: useStableCallback(() => {
      if (!grantId || !prepared || cloudProvider || BASKULE_HOSTED || state.phase !== "idle")
        return;
      // A cached missing-model status can predate a model selection; the environment decides.
      if (currentStatus?.supported === false) return;
      prewarmEnvironmentSpeech(prepared, runEnvironmentSpeech, bindAudioGrant(grantId));
    }),
    submitAfterDictation,
    stop: useStableCallback(() => (owns && session ? session.stop() : Promise.resolve())),
    /** Controls this draft's recording later, even once the editor shows another draft. */
    bindRecording: useStableCallback(() => {
      const owner = latestRef.current.input.ownerKey;
      const bound = () => {
        const current = latestRef.current.session;
        return current?.ownerKey === owner ? current : null;
      };
      return {
        stop: () => bound()?.stop() ?? Promise.resolve(),
        cancel: () => bound()?.cancel(),
      };
    }),
    cancel: useStableCallback(() => {
      startRequestRef.current += 1;
      setSetup(INITIAL_SETUP);
      if (owns) session?.cancel();
    }),
    skipPostProcessing: useStableCallback(() => {
      if (owns) session?.skipPostProcessing();
    }),
  };
}

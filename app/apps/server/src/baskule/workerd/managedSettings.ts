import { ProviderInstanceId, type ModelSelection } from "@t3tools/contracts";

export interface ManagedSettingsInput {
  readonly sessionDir: string;
  readonly providerId: string;
  readonly model: string;
}

export const managedModelSelection = (
  input: Omit<ManagedSettingsInput, "sessionDir">,
): ModelSelection => ({
  instanceId: ProviderInstanceId.make("pi"),
  model: `${input.providerId}/${input.model}`,
});

export const managedSettingsJson = (input: ManagedSettingsInput): string => {
  const model = managedModelSelection(input);
  return JSON.stringify(
    {
      providerInstances: {
        pi: {
          driver: "pi",
          enabled: true,
          config: { launchArgs: `--session-dir ${input.sessionDir}` },
        },
      },
      defaultModelSelection: model,
      textGenerationModelSelection: model,
      // No Done inbox in Baskule (rpcPolicy.ts refuses settle): the server never auto-settles.
      sidebarAutoSettleAfterDays: null,
      sidebarAutoSettleOnMerge: false,
      // Each suggestion is a model call no member asked for, so a space never makes one.
      promptSuggestionsEnabled: false,
    },
    null,
    2,
  );
};

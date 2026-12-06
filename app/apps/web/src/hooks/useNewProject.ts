import { scopeProjectRef } from "@t3tools/client-runtime/environment";

import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId, ScopedProjectRef } from "@t3tools/contracts";
import { msg } from "gt-react";

import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import { m } from "~/i18n/messages";
import { waitForProject } from "~/state/entities";
import { projectEnvironment } from "~/state/projects";

import { useAtomCommand } from "~/state/use-atom-command";

function errorMessage(error: unknown): string {
  return error instanceof Error && error.message.trim().length > 0
    ? error.message
    : m(msg("An error occurred."));
}

export function useNewProject() {
  const createNew = useAtomCommand(projectEnvironment.createNew, { reportFailure: false });

  return async (
    input: { readonly environmentId: EnvironmentId; readonly name: string },
    openProject: (projectRef: ScopedProjectRef, project: EnvironmentProject) => Promise<void>,
  ): Promise<boolean> => {
    const result = await createNew({
      environmentId: input.environmentId,
      input: { name: input.name },
    });
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: m(msg("Could not create the project")),
            description: errorMessage(squashAtomCommandFailure(result)),
          }),
        );
      }
      return false;
    }

    const { projectId, workspaceRoot, commitError } = result.value;
    toastManager.add(
      stackedThreadToast(
        commitError === undefined
          ? {
              type: "success",
              title: m(msg`Created ${{ name: input.name }}`),
              description: workspaceRoot,
            }
          : {
              type: "warning",
              title: m(msg`Created ${{ name: input.name }} without a first commit`),
              description: m(
                msg`${{ error: commitError }} The project is in ${{ path: workspaceRoot }}.`,
              ),
            },
      ),
    );

    const projectRef = scopeProjectRef(input.environmentId, projectId);
    // Wait for the stored project path; drafts use it as their key.
    const project = await waitForProject(projectRef).catch((error: unknown) => {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: m(msg("Failed to open project")),
          description: m(
            msg`${{ error: errorMessage(error) }} It will appear in the sidebar once this client catches up.`,
          ),
        }),
      );
      return null;
    });
    if (project === null) return true;
    await openProject(projectRef, project).catch((error: unknown) => {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: m(msg("Failed to open project")),
          description: errorMessage(error),
        }),
      );
    });
    return true;
  };
}

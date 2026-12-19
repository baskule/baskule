import { orderPinnedEnvironmentsFirst } from "@t3tools/client-runtime/state/presentation";
import type { EnvironmentId, EnvironmentMachineKind } from "@t3tools/contracts";
import * as Arr from "effect/Array";
import * as Order from "effect/Order";

import { mSource, msg } from "gt-react-native";

import { ENVIRONMENT_MACHINE_SYMBOLS } from "../../components/EnvironmentMachineSymbol";
import type { AppBarMenuItem } from "../../components/ui/AppBar.types";
import { BASKULE_FLAGS } from "../../baskule/flags";
import type { MessageResolver } from "../../i18n/messages";
import type { WorkspaceEnvironment } from "../../state/workspaceModel";

export interface HomeListFilterMenuEnvironment {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly icon: (typeof ENVIRONMENT_MACHINE_SYMBOLS)[EnvironmentMachineKind];
}

export function homeListFilterEnvironments(
  environments: ReadonlyArray<WorkspaceEnvironment>,
  machineByEnvironmentId: ReadonlyMap<EnvironmentId, EnvironmentMachineKind>,
) {
  return orderPinnedEnvironmentsFirst(
    Arr.sort(
      environments
        .filter((environment) => environment.isEnabled)
        .map((environment) => ({
          environmentId: environment.environmentId,
          label: environment.environmentLabel,
          icon: ENVIRONMENT_MACHINE_SYMBOLS[
            machineByEnvironmentId.get(environment.environmentId) ?? "server"
          ],
          connectionState: environment.connectionState,
          isPinned: environment.isPinned,
        })),
      Order.mapInput(Order.String, (environment: { readonly label: string }) => environment.label),
    ),
    (environment) => environment.isPinned,
  );
}

export interface HomeListFilterMenuProject {
  readonly key: string;
  readonly label: string;
}

export function buildHomeListFilterMenuItems(
  props: {
    readonly environments: ReadonlyArray<HomeListFilterMenuEnvironment>;
    readonly projects: ReadonlyArray<HomeListFilterMenuProject>;
    readonly selectedEnvironmentId: EnvironmentId | null;
    readonly selectedProjectKey: string | null;
    readonly onEnvironmentChange: (environmentId: EnvironmentId | null) => void;
    readonly onProjectChange: (projectKey: string | null) => void;
    readonly onSelectThreads?: () => void;
  },
  resolve: MessageResolver = mSource,
): AppBarMenuItem[] {
  const visible = visibleListFilters(props.environments, props.projects);
  const items: AppBarMenuItem[] = visible.environments.length
    ? [
        {
          id: "environment",
          title: BASKULE_FLAGS.projects ? resolve(msg("Environment")) : resolve(msg("Spaces")),
          items: [
            {
              id: "environment:all",
              title: BASKULE_FLAGS.projects
                ? resolve(msg("All environments"))
                : resolve(msg("All spaces")),
              selected: props.selectedEnvironmentId === null,
              onPress: () => props.onEnvironmentChange(null),
            },
            ...visible.environments.map((environment) => ({
              id: `environment:${environment.environmentId}`,
              title: environment.label,
              icon: environment.icon,
              selected: props.selectedEnvironmentId === environment.environmentId,
              onPress: () => props.onEnvironmentChange(environment.environmentId),
            })),
          ],
        },
      ]
    : [];

  if (visible.projects.length > 0) {
    items.push({
      id: "project",
      title: resolve(msg({ context: "filter menu heading" })`Project`),
      items: [
        {
          id: "project:all",
          title: resolve(msg("All projects")),
          selected: props.selectedProjectKey === null,
          onPress: () => props.onProjectChange(null),
        },
        ...visible.projects.map((project) => ({
          id: `project:${project.key}`,
          title: project.label,
          selected: props.selectedProjectKey === project.key,
          onPress: () => props.onProjectChange(project.key),
        })),
      ],
    });
  }

  return items;
}

export function visibleListFilters<Environment, Project>(
  environments: ReadonlyArray<Environment>,
  projects: ReadonlyArray<Project>,
) {
  return BASKULE_FLAGS.projects
    ? { environments, projects }
    : { environments: environments.length > 1 ? environments : [], projects: [] };
}

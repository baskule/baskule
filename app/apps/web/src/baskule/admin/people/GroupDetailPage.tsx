import { useMessages, msg } from "gt-react";

// baskule: one group: its name, its people and the permissions it gives them. Plugins choose
// their groups on their own page. "Everyone" has every person automatically and keeps its name.
import type { GroupInput } from "@t3tools/contracts/baskule";
import { Navigate, useNavigate } from "@tanstack/react-router";
import { UserPlusIcon, XIcon } from "lucide-react";
import { useState } from "react";

import { Button } from "../../../components/ui/button";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../../../components/ui/select";
import { Spinner } from "../../../components/ui/spinner";
import { Switch } from "../../../components/ui/switch";
import { baskuleApi } from "../../api";
import { refreshBaskuleMe } from "../../session";
import { Avatar, confirmAction, FormField, notifySuccess, useApiResource } from "../../ui";
import { PageMessage, PageRow, PageSection } from "../../views/BaskulePage";
import { PageHeading } from "../../views/BaskulePage";
import { ResourceState } from "../ResourceState";
import { groupName, groupsApi, notifyGroupError } from "./groups";
import { groupSummary } from "./GroupsPage";

export function GroupDetailPage({ id }: { readonly id: string }) {
  const t = useMessages();
  const navigate = useNavigate();
  // The parent remounts this per item (`key`), so one loader per mount keeps its identity.
  const [load] = useState(
    () => () =>
      Promise.all([groupsApi.list(), baskuleApi.people()]).then(([groups, people]) => ({
        group: groups.find((entry) => entry.id === id) ?? null,
        people,
      })),
  );
  const data = useApiResource(load);
  const [busy, setBusy] = useState<string | null>(null);
  const [name, setName] = useState<string | null>(null);
  const [adding, setAdding] = useState<string | null>(null);

  if (!data.data) {
    return <ResourceState error={data.error} loading={data.loading} empty emptyText="" />;
  }
  const { group, people } = data.data;
  if (!group) {
    return (
      <Navigate to="/admin/$section/$page" params={{ section: "people", page: "groups" }} replace />
    );
  }
  const builtin = group.builtin === "everyone";
  const shownName = groupName(group);

  const save = async (key: string, patch: Partial<GroupInput>, failure: string) => {
    setBusy(key);
    return (async () => {
      await groupsApi.update(group.id, patch);
      await data.reload();
      // The signed-in admin may have just gained or lost a permission.
      if (patch.permissions) void refreshBaskuleMe().catch(() => undefined);
      return true;
    })()
      .catch((cause: unknown) => {
        notifyGroupError(failure, cause);
        return false;
      })
      .finally(() => {
        setBusy(null);
      });
  };

  const members = people.filter((person) => group.members.includes(person.id));
  const candidates = people.filter(
    (person) => !group.members.includes(person.id) && person.status !== "deactivated",
  );
  const draftName = name ?? group.name;

  return (
    <>
      <PageHeading
        title={shownName}
        description={groupSummary(group, t)}
        trailing={
          builtin ? null : (
            <Button
              size="sm"
              variant="destructive-outline"
              disabled={busy !== null}
              onClick={() =>
                void confirmAction(
                  t(msg`Delete ${{ name: shownName }}?
Its people keep their accounts and spaces, but lose the plugins and permissions it gave them.`),
                  "destructive",
                ).then(async (confirmed) => {
                  if (!confirmed) return;
                  setBusy("delete");
                  try {
                    await groupsApi.remove(group.id);
                    notifySuccess(t(msg`${{ name: shownName }} was deleted`));
                    void navigate({
                      to: "/admin/$section/$page",
                      params: { section: "people", page: "groups" },
                    });
                  } catch (cause) {
                    setBusy(null);
                    notifyGroupError(t(msg`Could not delete ${{ name: shownName }}`), cause);
                  }
                })
              }
            >
              {t(msg("Delete group…"))}
            </Button>
          )
        }
      />

      {builtin ? null : (
        <form
          className="flex items-end gap-2 px-3 sm:px-4"
          onSubmit={(event) => {
            event.preventDefault();
            const next = draftName.trim();
            if (!next || next === group.name) return;
            void save("name", { name: next }, t(msg("Could not rename the group"))).then(
              (ok) => ok && setName(null),
            );
          }}
        >
          <FormField
            className="flex-1"
            label={t(msg("Name"))}
            value={draftName}
            onChange={(event) => setName(event.currentTarget.value)}
          />
          <Button
            type="submit"
            variant="outline"
            disabled={busy !== null || !draftName.trim() || draftName.trim() === group.name}
          >
            {t(msg("Rename"))}
          </Button>
        </form>
      )}

      <PageSection
        title={builtin ? t(msg("People")) : t(msg`People (${{ count: members.length }})`)}
      >
        {builtin ? (
          <PageMessage>
            {t(
              msg(
                "Everyone always includes every person, also the ones you add later. To give some people more, put them in another group.",
              ),
            )}
          </PageMessage>
        ) : (
          <>
            {members.length === 0 ? (
              <PageMessage>{t(msg("No one is in this group yet."))}</PageMessage>
            ) : null}
            {members.map((person) => (
              <PageRow
                key={person.id}
                muted={person.status === "deactivated"}
                leading={<Avatar name={person.name} />}
                trailing={
                  <Button
                    size="icon-sm"
                    variant="ghost"
                    aria-label={t(msg`Remove ${{ name: person.name }} from the group`)}
                    disabled={busy !== null}
                    onClick={() =>
                      void save(
                        `member:${person.id}`,
                        { members: group.members.filter((entry) => entry !== person.id) },
                        t(msg`Could not remove ${{ name: person.name }}`),
                      )
                    }
                  >
                    {busy === `member:${person.id}` ? <Spinner size="sm" /> : <XIcon />}
                  </Button>
                }
              >
                <span data-broadcast-private className="truncate text-sm text-foreground">
                  {person.name}
                </span>
                <span className="truncate text-xs text-muted-foreground">{person.email}</span>
              </PageRow>
            ))}
            <form
              className="flex flex-col gap-2 px-3 py-3 sm:flex-row sm:px-4"
              onSubmit={(event) => {
                event.preventDefault();
                if (!adding) return;
                void save(
                  "add",
                  { members: [...group.members, adding] },
                  t(msg("Could not add the person")),
                ).then((ok) => ok && setAdding(null));
              }}
            >
              <Select value={adding} onValueChange={(value) => setAdding(value as string | null)}>
                <SelectTrigger className="sm:flex-1" aria-label={t(msg("Person to add"))}>
                  <SelectValue data-broadcast-private={adding ? "" : undefined}>
                    {(value: string | null) =>
                      candidates.find((person) => person.id === value)?.name ?? (
                        <span className="text-muted-foreground">{t(msg("Choose a person"))}</span>
                      )
                    }
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup alignItemWithTrigger={false}>
                  {candidates.length === 0 ? (
                    <div className="px-2 py-1.5 text-sm text-muted-foreground">
                      {t(msg("Everyone is already in this group."))}
                    </div>
                  ) : (
                    candidates.map((person) => (
                      <SelectItem key={person.id} value={person.id}>
                        <span className="flex min-w-0 flex-col">
                          <span data-broadcast-private className="truncate">
                            {person.name}
                          </span>
                          <span className="truncate text-xs text-muted-foreground">
                            {person.email}
                          </span>
                        </span>
                      </SelectItem>
                    ))
                  )}
                </SelectPopup>
              </Select>
              <Button type="submit" disabled={busy !== null || !adding}>
                {busy === "add" ? <Spinner size="sm" /> : <UserPlusIcon />}
                {t(msg("Add"))}
              </Button>
            </form>
          </>
        )}
      </PageSection>

      <PageSection title={t(msg("Permissions"))}>
        <PageRow
          trailing={
            <>
              {busy === "permissions" ? <Spinner size="sm" tone="muted" /> : null}
              <Switch
                aria-label={t(msg("Can create team spaces"))}
                checked={group.permissions.canCreateSpaces}
                disabled={busy !== null}
                onCheckedChange={(canCreateSpaces) =>
                  void save(
                    "permissions",
                    { permissions: { ...group.permissions, canCreateSpaces } },
                    t(msg("Could not change the permission")),
                  )
                }
              />
            </>
          }
        >
          <span className="text-sm text-foreground">{t(msg("Can create team spaces"))}</span>
          <span className="text-xs text-muted-foreground">
            {t(msg("They become the owner of the spaces they create. Admins always can."))}
          </span>
        </PageRow>
      </PageSection>
    </>
  );
}

import { m as resolveMessage } from "../../i18n/messages";
import { msg, useMessages } from "gt-react";

// baskule: accepting an invitation link: the invited person sets their name and password.
import { useEffect, useState, type FormEvent } from "react";

import { Alert, AlertDescription } from "../../components/ui/alert";
import { Button } from "../../components/ui/button";
import { Spinner } from "../../components/ui/spinner";
import { StandalonePage } from "../../components/ui/standalone-page";
import { type Invitation, BaskuleApiError, baskuleApi } from "../api";
import { FormField, BaskuleWordmark, useApiResource } from "../ui";

export const MIN_PASSWORD_LENGTH = 8;

export function passwordProblem(password: string, confirmation: string): string | null {
  if (password.length < MIN_PASSWORD_LENGTH) {
    return resolveMessage(msg`Use at least ${{ MIN_PASSWORD_LENGTH }} characters.`);
  }
  if (confirmation.length > 0 && password !== confirmation)
    return resolveMessage(msg("The passwords don't match."));
  return null;
}

type LoadState =
  | { readonly status: "loading" }
  | { readonly status: "ready"; readonly invitation: Invitation }
  | { readonly status: "invalid"; readonly message: string };

function invitationErrorMessage(error: unknown): string {
  if (error instanceof BaskuleApiError) {
    if (error.status === 404) {
      return resolveMessage(
        msg("This invitation link is not valid, has expired or was already used."),
      );
    }
    return error.message;
  }
  return resolveMessage(msg("The invitation could not be loaded."));
}

/** Links carry the token in the fragment (`/invite#token=…`), so it never reaches a server log. */
export function tokenFromHash(hash: string): string | null {
  const token = new URLSearchParams(hash.replace(/^#/, "")).get("token")?.trim() ?? "";
  return token.length > 0 ? token : null;
}

export function InvitationView({ token }: { readonly token: string | null }) {
  const config = useApiResource(baskuleApi.authConfig);
  const t = useMessages();
  const [state, setState] = useState<LoadState>(() =>
    token === null
      ? {
          status: "invalid",
          message: t(msg("This link has no invitation in it. Copy the whole link.")),
        }
      : { status: "loading" },
  );
  const [name, setName] = useState("");
  const [password, setPassword] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showProblems, setShowProblems] = useState(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Cancel publication of the invitation HTTP response after navigation or token change.
  useEffect(() => {
    let cancelled = false;
    if (token === null) return;
    baskuleApi.invitation(token).then(
      (invitation) => {
        if (cancelled) return;
        setState({ status: "ready", invitation });
      },
      (cause: unknown) => {
        if (!cancelled) setState({ status: "invalid", message: invitationErrorMessage(cause) });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [token]);

  const problem = passwordProblem(password, confirmation);
  const mismatch = confirmation.length > 0 && password !== confirmation;

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setShowProblems(true);
    if (submitting || !token || !name.trim() || problem !== null || password !== confirmation) {
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      await baskuleApi.acceptInvitation(token, { name: name.trim(), password });
      window.location.assign("/");
    } catch (cause) {
      setError(invitationErrorMessage(cause));
      setSubmitting(false);
    }
  };

  return (
    <StandalonePage>
      <div className="flex flex-col gap-6">
        <div className="flex flex-col gap-2">
          <BaskuleWordmark className="text-base" />
          <h1 className="text-2xl font-semibold tracking-tight">
            {state.status === "invalid" ? t(msg("Invitation unavailable")) : t(msg("Join Baskule"))}
          </h1>
          {state.status === "ready" ? (
            <p className="text-sm text-muted-foreground">
              {t(msg("You were invited"))}
              {state.invitation.spaces.length > 0
                ? t(
                    msg` to ${{
                      value1: state.invitation.spaces
                        .map((space) => space.name ?? "a space")
                        .join(", "),
                    }}`,
                  )
                : ""}
              {state.invitation.role === "admin" ? t(msg(" as an administrator")) : ""}
              {t(msg(". Choose the name others will see, then choose how to sign in."))}
            </p>
          ) : null}
        </div>
        {state.status === "loading" ? (
          <p className="flex items-center gap-2 text-sm text-muted-foreground">
            <Spinner size="sm" tone="muted" />
            {t(msg("Checking the invitation…"))}
          </p>
        ) : state.status === "invalid" ? (
          <div className="flex flex-col gap-4">
            <Alert variant="error" role="alert">
              <AlertDescription>{state.message}</AlertDescription>
            </Alert>
            <p className="text-sm text-muted-foreground">
              {t(
                msg(
                  "Ask your administrator for a new link, or sign in if you already have an account.",
                ),
              )}
            </p>
            <Button variant="outline" render={<a href="/login" />}>
              {t(msg("Go to sign in"))}
            </Button>
          </div>
        ) : (
          <form className="flex flex-col gap-4" onSubmit={(event) => void submit(event)} noValidate>
            <FormField
              label={t(msg("Email"))}
              type="email"
              value={state.invitation.email}
              disabled
              readOnly
            />
            <FormField
              label={t(msg("Your name"))}
              name="name"
              autoComplete="name"
              autoFocus
              required
              value={name}
              error={showProblems && !name.trim() ? t(msg("Enter your name.")) : null}
              onChange={(event) => setName(event.currentTarget.value)}
            />
            {config.data?.password ? (
              <>
                <FormField
                  label={t(msg("Password"))}
                  type="password"
                  name="new-password"
                  autoComplete="new-password"
                  required
                  value={password}
                  hint={t(msg`At least ${{ MIN_PASSWORD_LENGTH }} characters.`)}
                  error={showProblems && password.length < MIN_PASSWORD_LENGTH ? problem : null}
                  onChange={(event) => setPassword(event.currentTarget.value)}
                />
                <FormField
                  label={t(msg("Confirm password"))}
                  type="password"
                  name="confirm-password"
                  autoComplete="new-password"
                  required
                  value={confirmation}
                  error={mismatch ? t(msg("The passwords don't match.")) : null}
                  onChange={(event) => setConfirmation(event.currentTarget.value)}
                />
              </>
            ) : null}
            {error ? (
              <Alert variant="error" role="alert">
                <AlertDescription>{error}</AlertDescription>
              </Alert>
            ) : null}
            {config.error ? (
              <Alert variant="error">
                <AlertDescription>{config.error}</AlertDescription>
              </Alert>
            ) : null}
            {config.data?.providers.map((provider) => (
              <Button
                type="button"
                variant="outline"
                key={provider.id}
                disabled={submitting || !name.trim()}
                onClick={() => {
                  if (!token) return;
                  setSubmitting(true);
                  setError(null);
                  void baskuleApi
                    .acceptProviderInvitation(token, name.trim(), provider.id)
                    .then(() => {
                      if (navigator.userAgent.includes("BaskuleDesktop/")) {
                        window.location.assign("/login");
                        return { url: "/login" };
                      }
                      return baskuleApi.providerSignIn(provider);
                    })
                    .then(
                      (result) => window.location.assign(result.url),
                      (cause) => {
                        setError(invitationErrorMessage(cause));
                        setSubmitting(false);
                      },
                    );
                }}
              >
                {t(msg`Join with ${{ provider: provider.name }}`)}
              </Button>
            ))}
            {config.data?.password ? (
              <Button type="submit" disabled={submitting}>
                {submitting ? <Spinner size="sm" /> : null}
                {submitting ? t(msg("Creating your account…")) : t(msg("Create account"))}
              </Button>
            ) : null}
          </form>
        )}
      </div>
    </StandalonePage>
  );
}

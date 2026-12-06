import { m as resolveMessage } from "../../i18n/messages";
import { msg, useMessages } from "gt-react";

// baskule: Settings → Desktop app: apps for the running release, connecting a
// device, and in the desktop app the server it uses.
import { DownloadIcon } from "lucide-react";

import { AboutVersionSection } from "../../components/settings/SettingsPanels";
import { Button } from "../../components/ui/button";
import { SettingsPageContainer } from "../../components/settings/settingsLayout";
import { Spinner } from "../../components/ui/spinner";
import { type Download, baskuleApi } from "../api";
import { useApiResource } from "../ui";
import { ConnectDeviceSection } from "./ConnectDeviceSection";
import { PageMessage, PageRow, PageSection } from "./BaskulePage";

const PLATFORM_LABELS: Record<Download["platform"], string> = {
  get linux() {
    return resolveMessage(msg("Linux"));
  },
  get windows() {
    return resolveMessage(msg("Windows"));
  },
  macos: "macOS",
  get android() {
    return resolveMessage(msg("Android"));
  },
  ios: "iOS",
};

export function visitorPlatform(userAgent: string): Download["platform"] | null {
  if (/iphone|ipad|ipod/i.test(userAgent)) return "ios";
  if (/android/i.test(userAgent)) return "android";
  if (/windows/i.test(userAgent)) return "windows";
  if (/mac os x|macintosh/i.test(userAgent)) return "macos";
  if (/linux|x11/i.test(userAgent)) return "linux";
  return null;
}

/** The visitor's platform first, then the others in a stable order. */
export function orderDownloads(
  downloads: ReadonlyArray<Download>,
  platform: Download["platform"] | null,
): ReadonlyArray<Download> {
  const order: ReadonlyArray<Download["platform"]> = [
    "linux",
    "windows",
    "macos",
    "android",
    "ios",
  ];
  return [...downloads].toSorted((left, right) => {
    if (platform !== null && (left.platform === platform) !== (right.platform === platform)) {
      return left.platform === platform ? -1 : 1;
    }
    return order.indexOf(left.platform) - order.indexOf(right.platform);
  });
}

export function DownloadsView() {
  const t = useMessages();
  const info = useApiResource(baskuleApi.downloads);
  const platform = visitorPlatform(navigator.userAgent);
  const downloads = orderDownloads(info.data ?? [], platform);
  const version = downloads[0]?.version ?? null;
  return (
    <SettingsPageContainer>
      <DesktopServerSection />
      {window.desktopBridge ? (
        <PageSection title={t(msg("Updates"))}>
          <AboutVersionSection />
        </PageSection>
      ) : null}
      <PageSection
        title={version ? t(msg`Apps · version ${{ version }}`) : t(msg("Apps"))}
        description={t(
          msg("The desktop app keeps you signed in and opens Baskule in its own window."),
        )}
      >
        {info.error && downloads.length === 0 ? <PageMessage>{info.error}</PageMessage> : null}
        {info.loading && !info.data ? (
          <PageMessage>
            <span className="inline-flex items-center gap-2">
              <Spinner size="sm" tone="muted" />
              {t(msg("Loading…"))}
            </span>
          </PageMessage>
        ) : null}
        {info.data && downloads.length === 0 ? (
          <PageMessage>{t(msg("No app was published with this installation yet."))}</PageMessage>
        ) : null}
        {downloads.map((download, index) => {
          const primary = index === 0 && download.platform === platform;
          return (
            <PageRow
              key={download.id}
              trailing={
                <Button
                  size="sm"
                  variant={primary ? "default" : "outline"}
                  render={<a href={download.url} target="_blank" rel="noreferrer" />}
                >
                  <DownloadIcon />
                  {t(msg("Download"))}
                </Button>
              }
            >
              <span className="truncate text-sm text-foreground">
                {download.label}
                {primary ? (
                  <span className="text-muted-foreground"> {t(msg("· for this computer"))}</span>
                ) : null}
              </span>
              <span className="truncate text-xs text-muted-foreground">
                {PLATFORM_LABELS[download.platform]} · {download.format}
                <span className="max-sm:hidden"> · {download.fileName}</span>
              </span>
            </PageRow>
          );
        })}
      </PageSection>
      <ConnectDeviceSection />
    </SettingsPageContainer>
  );
}

/** Only in the desktop app: the installation it signs in to, and how to switch. */
function DesktopServerSection() {
  const t = useMessages();
  const desktop = window.desktopBridge;
  if (!desktop?.connectBaskuleServer) return null;
  return (
    <PageSection title={t(msg("Server"))}>
      <PageRow
        trailing={
          <Button
            size="sm"
            variant="outline"
            onClick={() => window.location.assign("/login?server=1")}
          >
            {t(msg("Connect to a server"))}
          </Button>
        }
      >
        <span className="truncate text-sm text-foreground">
          {desktop.getBaskuleServer?.() ?? window.location.origin}
        </span>
      </PageRow>
    </PageSection>
  );
}

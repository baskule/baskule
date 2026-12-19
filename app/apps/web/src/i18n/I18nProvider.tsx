import { GTProvider } from "gt-react";
import { useSyncExternalStore, type ReactNode } from "react";

import { BaskuleMessagesSource } from "../baskule/messages";
import { getFormattingLocale, subscribeI18n } from "./runtime";

export function useFormattingLocale(): string | undefined {
  return useSyncExternalStore(subscribeI18n, getFormattingLocale);
}

export function I18nProvider({ children }: { readonly children: ReactNode }) {
  return (
    <GTProvider>
      {/* baskule: before the children, which may resolve messages outside React. */}
      <BaskuleMessagesSource />
      {children}
    </GTProvider>
  );
}

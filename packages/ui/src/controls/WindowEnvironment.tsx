/**
 * Points Ark UI at the window its children are in, so their menus, dialogs and lists open in that window's document. Every section
 * of the page is wrapped in one.
 *
 * Given no value, Ark UI's provider finds the document through a hidden element of its own each time a popup needs it, so a section
 * that is moved to another window takes its popups with it.
 */
import { EnvironmentProvider } from '@ark-ui/react';
import type { ReactNode } from 'react';

export function WindowEnvironment({ children }: { children: ReactNode }) {
  return <EnvironmentProvider>{children}</EnvironmentProvider>;
}

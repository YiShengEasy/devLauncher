interface Window {
  readonly devLauncherServer: Readonly<{origin: string; publicIP: string; turnHost: string; turnEnabled?: boolean}>;
}

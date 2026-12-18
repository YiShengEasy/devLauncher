import { locale, syncPassiveLocale } from "./i18n";
import ReactDOM from "react-dom/client";
import { lazy, Suspense } from "react";
import { BUILTIN_REGISTRY } from "./builtins/_registry";
import { ThemeRuntime } from "./components/ThemeRuntime";
import "./index.css";
import "./components/ui/controls.css";

const SearchEntryApp = lazy(() => import("./entry/SearchEntryApp").then(m => ({ default: m.SearchEntryApp })));
const PluginHostApp = lazy(() => import("./plugins/PluginHostApp").then(m => ({ default: m.PluginHostApp })));
const PinnedScreenshotApp = lazy(() => import("./builtins/screenshot/PinnedScreenshotApp").then(m => ({ default: m.PinnedScreenshotApp })));
const App = lazy(() => import("./App"));
const IslandEntryApp = lazy(() => import("./entry/IslandEntryApp"));
const PetEntryApp = lazy(() => import("./entry/PetEntryApp").then(m => ({ default: m.PetEntryApp })));
const UiAuditPreviewApp = lazy(() => import("./entry/UiAuditPreviewApp").then(m => ({ default: m.UiAuditPreviewApp })));
const BrowserPreviewApp = lazy(() => import("./entry/BrowserPreviewApp").then(m => ({ default: m.BrowserPreviewApp })));

document.documentElement.lang = locale === "en" ? "en" : "zh-CN";

const params = new URLSearchParams(window.location.search);
const entry = params.get("entry");
const preview = params.get("preview");
const view = entry === "operations" || preview === "operations" ? "operations" : params.get("view");
const plugin = view ? BUILTIN_REGISTRY.find((item) => item.manifest.id === view) : null;
const isTauriRuntime = Boolean((window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__);

if (entry === "island" || entry === "pet") syncPassiveLocale();

if (isTauriRuntime && !entry && !view && !preview) {
  void import("@tauri-apps/api/event").then(({ emit }) => emit("interface-language", locale === "en"));
}

function RoutedApp() {
  if (preview === "ui-audit") return <UiAuditPreviewApp />;
  if (preview === "pet-motion" || (!isTauriRuntime && !entry && !view)) return <BrowserPreviewApp />;
  if (entry === "search") return <SearchEntryApp />;
  if (entry === "island") return <IslandEntryApp />;
  if (entry === "pet") return <PetEntryApp />;
  if (entry === "plugin-host") return <PluginHostApp />;
  if (entry === "screenshot-pin") return <PinnedScreenshotApp />;

  if (plugin) return <plugin.App />;

  return <App />;
}

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <ThemeRuntime load={Boolean(entry || view || preview)}>
    <Suspense fallback={null}><RoutedApp /></Suspense>
  </ThemeRuntime>,
);

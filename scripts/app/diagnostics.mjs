import { MODULE_ID, t } from "../config.mjs";
import { collectDiagnostics, formatDiagnostics } from "../data/diagnostics.mjs";

const { ApplicationV2, HandlebarsApplicationMixin } = foundry.applications.api;

/**
 * The Diagnostics window, opened from the module's settings menu. It builds the report in
 * data/diagnostics.mjs when it opens and offers it three ways: read it in the window, copy it, or
 * save it as a file. The bug report template asks for the copied text.
 *
 * Opening it is the "generate" step: the report reflects the moment the window was opened, and
 * Refresh rebuilds it, so a GM can reproduce a problem and then refresh to catch its errors.
 */
export class DiagnosticsApp extends HandlebarsApplicationMixin(ApplicationV2) {

  static DEFAULT_OPTIONS = {
    id: "sogrom-diagnostics",
    classes: ["sogrom-diagnostics"],
    window: {
      title: `${MODULE_ID}.diagnostics.title`,
      icon: "fa-solid fa-stethoscope",
      resizable: true
    },
    position: { width: 760, height: 640 },
    actions: {
      refresh: DiagnosticsApp.#onRefresh,
      copy: DiagnosticsApp.#onCopy,
      download: DiagnosticsApp.#onDownload
    }
  };

  static PARTS = {
    body: { template: `modules/${MODULE_ID}/templates/diagnostics.hbs` }
  };

  /** The text of the last report built, which Copy and Download hand over unchanged. */
  #report = "";

  /** @override */
  async _prepareContext() {
    try {
      this.#report = formatDiagnostics(await collectDiagnostics());
    } catch ( err ) {
      // The report is how a broken world gets diagnosed, so a failure building it is reported in
      // its place rather than leaving an empty window.
      this.#report = `### Simple D&D Character Creator diagnostics\n\nThe report could not be built:\n\n` +
        `\`\`\`text\n${err?.stack ?? err}\n\`\`\`\n`;
    }
    return { report: this.#report };
  }

  static async #onRefresh() {
    await this.render();
    ui.notifications.info(t("diagnostics.refreshed"));
  }

  static async #onCopy() {
    try {
      await game.clipboard.copyPlainText(this.#report);
      ui.notifications.info(t("diagnostics.copied"));
    } catch {
      // A browser that refuses clipboard access still lets the text be selected by hand.
      this.element.querySelector("textarea")?.select();
      ui.notifications.warn(t("diagnostics.copyFailed"));
    }
  }

  static #onDownload() {
    const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-");
    foundry.utils.saveDataToFile(this.#report, "text/markdown", `character-creator-diagnostics-${stamp}.md`);
  }
}

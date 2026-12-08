// Bounded context UI MD (solo lectura, D11). Expone el constructor de la
// app Hono; el servidor Node (Hono/node-server) lo consume `amh start`.

export { createUiApp, type UiAppOptions } from "./server.js";
export { UI_CSS } from "./css.js";
export {
  esc,
  renderMarkdown,
  layout,
} from "./render.js";
export { estadoTag, tipoChip, chip, tag, btn } from "./components.js";
export * as views from "./views.js";
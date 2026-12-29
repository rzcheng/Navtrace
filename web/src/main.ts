import "@fontsource-variable/overpass/wght.css";
import "@fontsource-variable/overpass-mono/wght.css";
import "./styles/tokens.css";
import "./styles/components.css";
import { App } from "./core/app.ts";
import { mountShell } from "./ui/shell.ts";

const app = new App();
mountShell(document.getElementById("app")!, app);
void app.start();

// Lets the browser tests drive the page without guessing at pixels.
declare global {
  interface Window {
    navtraceLab?: App;
  }
}
window.navtraceLab = app;

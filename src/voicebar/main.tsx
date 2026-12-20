// The page of the voice control bar (`VC-1`). It is a second window: it must not load the
// main app or call `bootstrap()`, or every background job would start twice.
import ReactDOM from "react-dom/client";

import "@fontsource-variable/newsreader";
import "@fontsource/inter/400.css";
import "@fontsource/inter/500.css";
import "@fontsource/inter/600.css";

import "../styles/tokens.css";
import "../styles/global.css";

import VoiceBar from "./VoiceBar";

window.addEventListener("contextmenu", (e) => e.preventDefault());

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(<VoiceBar />);

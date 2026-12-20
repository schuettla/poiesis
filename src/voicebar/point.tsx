// The page over the screen that draws the ring (`VC-12`). Like the bar's page it must not load
// the main app.
import ReactDOM from "react-dom/client";

import "@fontsource/inter/400.css";
import "@fontsource/inter/500.css";

import "../styles/tokens.css";
import "../styles/global.css";

import VoicePoint from "./VoicePoint";

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(<VoicePoint />);

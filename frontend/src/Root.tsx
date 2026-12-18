import { useState } from "react";
import { BrowserRouter, Route, Routes } from "react-router";
import App from "./App";
import OverviewPage from "./OverviewPage";
import type { MixClip } from "./mix";

export default function Root() {
    const [mixClips, setMixClips] = useState<readonly MixClip[]>([]);
    return <BrowserRouter>
        <Routes>
            <Route path="/" element={<App />} />
            <Route path="/overview" element={<OverviewPage clips={mixClips} setClips={setMixClips} />} />
        </Routes>
    </BrowserRouter>;
}

import { useState } from "react";
import { BrowserRouter, Route, Routes } from "react-router";
import App from "./App";
import OverviewPage from "./OverviewPage";
import type { MixClip } from "./mix";
import type { SavedSong } from "./songApi";

export default function Root() {
    const [mixClips, setMixClips] = useState<readonly MixClip[]>([]);
    const [generatedSong, setGeneratedSong] = useState<{
        song: SavedSong; sourceSnapshot: string;
    } | null>(null);
    return <BrowserRouter>
        <Routes>
            <Route path="/" element={<App />} />
            <Route path="/overview" element={<OverviewPage clips={mixClips} setClips={setMixClips}
                generatedSong={generatedSong} setGeneratedSong={setGeneratedSong} />} />
        </Routes>
    </BrowserRouter>;
}

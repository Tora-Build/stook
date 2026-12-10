import "./lib/polyfills";
import React, { lazy, Suspense, useMemo, type ReactNode } from "react";
import ReactDOM from "react-dom/client";
import { BrowserRouter, Navigate, Route, Routes, useLocation } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ConnectionProvider, WalletProvider } from "@solana/wallet-adapter-react";
import { WalletModalProvider } from "@solana/wallet-adapter-react-ui";
import "@solana/wallet-adapter-react-ui/styles.css";
import "./styles.css";
// The new look: tokens and base styles, the shell (header, footer), then one file per page.
import "./web/tokens.css";
import "./web/shell.css";
import "./web/home.css";
import "./web/trade.css";
import "./web/house.css";
import "./web/yours.css";
import "./web/board.css";
import "./web/list.css";
import "./web/how.css";
import "./web/calibration.css";
// The simple kit (u- classes) last, so its parts win ties.
import "./web/ui.css";
import { RPC_URL, WS_URL, rpcFetch } from "./lib/config";
import { ToastProvider } from "./components/Toast";
import { ThemeProvider } from "./components/Theme";
import { Layout } from "./components/Layout";
import { Markets } from "./pages/Markets";
// The street loads first; a round, a coin, the statement and the walk-through
// (the tower, the ticket, the trading SDK) load when they are opened.
const Market = lazy(() => import("./pages/Market").then((m) => ({ default: m.Market })));
const How = lazy(() => import("./pages/How").then((m) => ({ default: m.How })));
const Coin = lazy(() => import("./pages/Coin").then((m) => ({ default: m.Coin })));
const Floors = lazy(() => import("./pages/Floors").then((m) => ({ default: m.Floors })));
const CallLink = lazy(() => import("./pages/CallLink").then((m) => ({ default: m.CallLink })));
const Yours = lazy(() => import("./pages/Yours").then((m) => ({ default: m.Yours })));
const BoardPage = lazy(() => import("./pages/Board").then((m) => ({ default: m.BoardPage })));
const List = lazy(() => import("./pages/List").then((m) => ({ default: m.List })));
const Earn = lazy(() => import("./pages/Earn").then((m) => ({ default: m.Earn })));
const Cone = lazy(() => import("./pages/Cone").then((m) => ({ default: m.Cone })));
const Calibration = lazy(() => import("./pages/Calibration").then((m) => ({ default: m.Calibration })));
const NotFound = lazy(() => import("./pages/NotFound").then((m) => ({ default: m.NotFound })));
/** The old /rush page is gone: its links land on /cone, query kept. */
function ToCone() {
  const { search } = useLocation();
  return <Navigate to={`/cone${search}`} replace />;
}
const Page = ({ children }: { children: ReactNode }) => <Suspense fallback={<p className="wrap ss-loading">Loading</p>}>{children}</Suspense>;

// Inter for every word and number. Added here, not in index.html, so the font
// loads with the stylesheets that use it.
if (!document.querySelector("link[data-inter]")) {
  const l = document.createElement("link");
  l.rel = "stylesheet"; l.dataset.inter = "";
  l.href = "https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800;900&display=swap";
  document.head.appendChild(l);
}

const qc = new QueryClient({ defaultOptions: { queries: { retry: 1, refetchOnWindowFocus: false } } });

function App() {
  // Wallets register through Wallet Standard and are discovered; listing
  // adapters here only produces "already registered" warnings.
  const wallets = useMemo(() => [], []);
  return (
    <ConnectionProvider endpoint={RPC_URL} config={{ commitment: "confirmed", wsEndpoint: WS_URL, fetch: rpcFetch }}>
      <WalletProvider wallets={wallets} autoConnect>
        <WalletModalProvider>
          <QueryClientProvider client={qc}>
            <ThemeProvider>
            <ToastProvider>
              <BrowserRouter>
                <Routes>
                  <Route element={<Layout />}>
                    <Route index element={<Markets />} />
                    <Route path="/m/:id" element={<Page><Market /></Page>} />
                    <Route path="/how" element={<Page><How /></Page>} />
                    <Route path="/c/:symbol" element={<Page><Coin /></Page>} />
                    <Route path="/call/:symbol" element={<Page><CallLink /></Page>} />
                    <Route path="/earn" element={<Page><Earn /></Page>} />
                    <Route path="/yours" element={<Page><Yours /></Page>} />
                    <Route path="/board" element={<Page><BoardPage /></Page>} />
                    <Route path="/list" element={<Page><List /></Page>} />
                    <Route path="/calibration" element={<Page><Calibration /></Page>} />
                    <Route path="/rush" element={<ToCone />} />
                    <Route path="/cone" element={<Page><Cone /></Page>} />
                    <Route path="/floors" element={<Page><Floors /></Page>} />
                    <Route path="*" element={<Page><NotFound /></Page>} />
                  </Route>
                </Routes>
              </BrowserRouter>
            </ToastProvider>
            </ThemeProvider>
          </QueryClientProvider>
        </WalletModalProvider>
      </WalletProvider>
    </ConnectionProvider>
  );
}

ReactDOM.createRoot(document.getElementById("root")!).render(<React.StrictMode><App /></React.StrictMode>);

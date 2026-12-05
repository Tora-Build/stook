// "Connect a wallet to ..." in one place: one line and the button that opens the wallet list.
import { useWalletModal } from "@solana/wallet-adapter-react-ui";
import { Empty } from "./Empty";

export function ConnectEmpty({ line, title = "No wallet connected" }: { line: string; title?: string }) {
  const modal = useWalletModal();
  return (
    <Empty
      art={<svg viewBox="0 0 64 64" width="64" height="64" fill="none"><rect x="8" y="16" width="48" height="36" rx="8" stroke="currentColor" strokeWidth="3" /><path d="M8 26h48" stroke="currentColor" strokeWidth="3" /><circle cx="44" cy="38" r="3" fill="currentColor" /></svg>}
      title={title}
      line={line}
      action={<button type="button" className="u-btn" onClick={() => modal.setVisible(true)}>Connect wallet</button>}
    />
  );
}

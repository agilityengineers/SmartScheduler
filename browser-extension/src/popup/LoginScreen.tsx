import { useState } from 'react';

interface LoginScreenProps {
  /** Re-check whether the website session is now available. */
  onCheckAgain: () => void;
}

/**
 * The extension has no sign-in form of its own: people sign in on the
 * SmartScheduler website (Clerk), and the extension shares that session.
 */
export function LoginScreen({ onCheckAgain }: LoginScreenProps) {
  const [opened, setOpened] = useState(false);

  const openSignIn = async () => {
    await chrome.runtime.sendMessage({ type: 'OPEN_SIGN_IN' });
    setOpened(true);
  };

  return (
    <div className="login-container">
      <div className="login-logo">S</div>
      <h1 className="login-heading">SmartScheduler</h1>
      <p className="login-subheading">Sign in on the SmartScheduler website and the extension will use the same account.</p>

      <div className="login-form">
        <button type="button" className="btn btn-primary" style={{ width: '100%' }} onClick={openSignIn}>
          Sign in on SmartScheduler
        </button>
        {opened && (
          <button type="button" className="btn" style={{ width: '100%' }} onClick={onCheckAgain}>
            I've signed in
          </button>
        )}
      </div>
    </div>
  );
}

import { AlertTriangle, RefreshCw } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { describeLoadError } from '@/lib/loadState';

interface ErrorStateProps {
  /** What failed to load, as it reads in a sentence: "your contacts". */
  what: string;
  error?: unknown;
  onRetry: () => void;
  isRetrying?: boolean;
  /** A smaller version for use inside a card. */
  compact?: boolean;
  className?: string;
}

/**
 * Shown in place of a list or dashboard whose data could not be loaded.
 * Distinct from an empty state on purpose: it says the load failed, shows
 * the server's message (with its reference, when there is one) and offers a
 * retry.
 */
export function ErrorState({ what, error, onRetry, isRetrying = false, compact = false, className = '' }: ErrorStateProps) {
  return (
    <div
      role="alert"
      data-testid="error-state"
      className={`flex flex-col items-center justify-center text-center px-4 ${compact ? 'py-4' : 'py-12'} ${className}`}
    >
      <AlertTriangle className={`text-amber-500 ${compact ? 'h-6 w-6 mb-2' : 'h-12 w-12 mb-3'}`} aria-hidden="true" />
      <h2 className={`font-medium text-neutral-800 dark:text-slate-100 mb-1 ${compact ? 'text-sm' : 'text-lg'}`}>
        Couldn't load {what}
      </h2>
      <p className="text-sm text-neutral-600 dark:text-slate-400 mb-4 max-w-md">
        {describeLoadError(error, what)}
      </p>
      <Button variant="outline" size={compact ? 'sm' : 'default'} onClick={onRetry} disabled={isRetrying}>
        <RefreshCw className={`h-4 w-4 mr-2 ${isRetrying ? 'animate-spin' : ''}`} aria-hidden="true" />
        {isRetrying ? 'Retrying...' : 'Try again'}
      </Button>
    </div>
  );
}

export default ErrorState;

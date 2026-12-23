export const ownerView = () => typeof window !== 'undefined' && new URLSearchParams(location.search).get('owner') === '1';

let expires = 0;
let timer: ReturnType<typeof setTimeout> | undefined;

export function leaveOwner() {
  document.documentElement.style.visibility = 'hidden';
  location.replace('/');
}

// An expired session must not leave the last private graph on screen after a failed poll.
export async function viewerFetch(path: string, options?: RequestInit) {
  const owner = ownerView();
  const res = await fetch(owner ? '/owner/' + path.replace(/^\.\//, '') : path, { cache: 'no-store', ...options });
  if (owner) {
    const until = Number(res.headers.get('X-Session-Until'));
    if (res.status === 401 || (res.ok && (!Number.isSafeInteger(until) || until <= Date.now()))) {
      leaveOwner();
      throw new Error('Session expired');
    }
    if (res.ok && until !== expires) {
      expires = until;
      clearTimeout(timer);
      timer = setTimeout(leaveOwner, until - Date.now());
    }
  }
  return res;
}

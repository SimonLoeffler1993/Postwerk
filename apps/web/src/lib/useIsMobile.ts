import { useEffect, useState } from 'react';

const QUERY = '(max-width: 760px)';

/** Schmale Ansicht (Smartphone) */
export function useIsMobile() {
  const [m, setM] = useState(() => window.matchMedia(QUERY).matches);
  useEffect(() => {
    const mql = window.matchMedia(QUERY);
    const on = () => setM(mql.matches);
    mql.addEventListener('change', on);
    return () => mql.removeEventListener('change', on);
  }, []);
  return m;
}

import { useEffect } from 'react';
import { useLocation } from 'react-router-dom';
import { metaPixel } from '../lib/analytics/metaPixel';

/** Sends a Meta Pixel PageView on each storefront page change. Renders nothing; off unless configured. */
export default function MetaPixelTracker() {
  const { pathname } = useLocation();
  useEffect(() => {
    metaPixel()?.pageView(pathname);
  }, [pathname]);
  return null;
}

'use client';

import { useLayoutEffect, useRef, type ComponentPropsWithoutRef, type RefObject } from 'react';

import { attachReviewVideo } from './reviewMedia';

export function ReviewVideo({ videoRef, src, ...props }: ComponentPropsWithoutRef<'video'> & {
  src: string;
  videoRef?: RefObject<HTMLVideoElement | null>;
}) {
  const ref = useRef<HTMLVideoElement>(null);
  useLayoutEffect(() => {
    const node = ref.current;
    if (node) return attachReviewVideo(node, src, videoRef);
  }, [src, videoRef]);

  return <video {...props} src={src} ref={ref} controls playsInline />;
}

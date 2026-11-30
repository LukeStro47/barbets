import { cn } from '@/lib/cn';

/** An "@nickname" mention, italicized everywhere it appears so it always reads as a reference to a person rather than plain text.
 *  The small right padding holds the last glyph's italic overhang: inside a truncating (overflow-hidden)
 *  parent it was clipped otherwise, so "@andi" read as "@and". */
export function Mention({ nickname, className }: { nickname: string; className?: string }) {
  return <span className={cn('italic pr-[0.12em]', className)}>@{nickname}</span>;
}

type KiroLogoProps = {
  className?: string;
};

/** Kiro (formerly Amazon Q Developer) mark used in agent pickers and session rows. */
export default function KiroLogo({ className = 'w-5 h-5' }: KiroLogoProps) {
  return (
    <svg
      className={className}
      viewBox="0 0 24 24"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden="true"
    >
      <defs>
        <linearGradient id="kiro-brand" x1="3" y1="21" x2="21" y2="3" gradientUnits="userSpaceOnUse">
          <stop stopColor="#12B886" />
          <stop offset="1" stopColor="#0B7285" />
        </linearGradient>
      </defs>
      <path
        d="M5 3.5h4.2v6.1l5.2-6.1h5.1l-6.3 7.2 6.6 9.8h-5.2l-4.3-6.6-1.1 1.2v5.4H5V3.5Z"
        fill="url(#kiro-brand)"
      />
    </svg>
  );
}

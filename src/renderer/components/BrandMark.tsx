import { useId } from 'react'

const SQUIRCLE_PATH =
  'M 377.27 96 L 646.73 96 C 727.72 96 768.21 96 811.81 109.78 C 859.4 127.11 896.89 164.6 914.22 212.19 C 928 255.79 928 296.28 928 377.27 L 928 646.73 C 928 727.72 928 768.21 914.22 811.81 C 896.89 859.4 859.4 896.89 811.81 914.22 C 768.21 928 727.72 928 646.73 928 L 377.27 928 C 296.28 928 255.79 928 212.19 914.22 C 164.6 896.89 127.11 859.4 109.78 811.81 C 96 768.21 96 727.72 96 646.73 L 96 377.27 C 96 296.28 96 255.79 109.78 212.19 C 127.11 164.6 164.6 127.11 212.19 109.78 C 255.79 96 296.28 96 377.27 96 Z'

const SQUIRCLE_INNER_PATH =
  'M 376.22 98 L 647.78 98 C 727.89 98 767.95 98 811.07 111.63 C 858.15 128.77 895.23 165.85 912.37 212.93 C 926 256.05 926 296.11 926 376.22 L 926 647.78 C 926 727.89 926 767.95 912.37 811.07 C 895.23 858.15 858.15 895.23 811.07 912.37 C 767.95 926 727.89 926 647.78 926 L 376.22 926 C 296.11 926 256.05 926 212.93 912.37 C 165.85 895.23 128.77 858.15 111.63 811.07 C 98 767.95 98 727.89 98 647.78 L 98 376.22 C 98 296.11 98 256.05 111.63 212.93 C 128.77 165.85 165.85 128.77 212.93 111.63 C 256.05 98 296.11 98 376.22 98 Z'

const STAR_PATH =
  'M 499.4 258.07 Q 504 249.61 508.6 258.07 C 523.41 397.99 580.26 459.12 709.93 475.4 Q 718.39 480 709.93 484.6 C 580.26 500.88 523.41 562.01 508.6 701.93 Q 504 710.39 499.4 701.93 C 484.59 562.01 427.74 500.88 298.07 484.6 Q 289.61 480 298.07 475.4 C 427.74 459.12 484.59 397.99 499.4 258.07 Z'

const BACK_ORBIT_PATH =
  'M 241.3 749.6 C 237.1 745.5 223.1 734.2 216 725.2 C 208.9 716.2 203.1 706.1 198.7 695.7 C 194.4 685.2 191.5 673.9 189.9 662.4 C 188.4 650.8 188.4 638.7 189.6 626.5 C 190.8 614.3 193.4 601.6 197.1 588.9 C 200.9 576.2 206 563.3 212.2 550.4 C 218.4 537.5 225.8 524.4 234.2 511.5 C 242.7 498.6 252.3 485.6 262.7 473 C 273.2 460.4 284.7 447.8 297 435.7 C 309.2 423.6 322.4 411.7 336.2 400.4 C 350 389.1 364.6 378.1 379.6 367.9 C 394.6 357.6 410.2 347.8 426.1 338.9 C 442 329.9 458.4 321.6 474.7 314.1 C 491.1 306.7 507.8 300 524.3 294.2 C 540.7 288.4 557.4 283.4 573.6 279.4 C 589.9 275.4 606.1 272.3 621.7 270.2 C 637.4 268.1 652.8 267 667.5 266.8 C 682.2 266.7 696.5 267.5 710 269.4 C 723.5 271.3 736.5 274.1 748.5 278.1 C 760.5 282 776.4 290.4 782 292.9 L 768.4 314.8 C 763.8 312.5 750.8 304.6 740.5 300.8 C 730.2 296.9 718.8 293.8 706.6 291.7 C 694.4 289.6 681.2 288.4 667.4 288.2 C 653.7 288 639.1 288.7 624.3 290.5 C 609.4 292.2 593.8 294.9 578.2 298.6 C 562.6 302.2 546.5 306.9 530.6 312.4 C 514.6 317.9 498.4 324.3 482.6 331.5 C 466.7 338.7 450.8 346.8 435.4 355.4 C 420.1 364.1 404.8 373.6 390.3 383.5 C 375.8 393.5 361.6 404.2 348.4 415.1 C 335.1 426.1 322.3 437.7 310.6 449.5 C 298.9 461.2 288 473.4 278.1 485.6 C 268.3 497.8 259.4 510.3 251.7 522.6 C 244 535 237.3 547.4 231.9 559.5 C 226.6 571.6 222.4 583.7 219.4 595.1 C 216.4 606.6 214.7 617.9 214.2 628.4 C 213.6 638.9 214.4 649 216.1 658.2 C 217.9 667.5 220.8 676.1 224.7 684 C 228.6 691.8 233.6 699 239.5 705.4 C 245.4 711.9 256.7 719.8 260.1 722.7 Z'

const FRONT_ORBIT_PATH =
  'M 782 292.9 C 786 295.8 798.8 303.9 806 310.5 C 813.2 317.1 819.7 324.5 825.1 332.5 C 830.6 340.5 835.2 349.3 838.7 358.5 C 842.2 367.7 844.7 377.6 846.1 387.7 C 847.6 397.8 848 408.5 847.4 419.3 C 846.8 430 845.2 441.2 842.6 452.5 C 840 463.7 836.4 475.2 831.9 486.7 C 827.5 498.1 822 509.8 815.8 521.3 C 809.5 532.8 802.4 544.4 794.5 555.8 C 786.6 567.2 777.8 578.6 768.4 589.7 C 759 600.8 748.8 611.8 738 622.4 C 727.2 633 715.8 643.4 703.8 653.4 C 691.9 663.3 679.4 673 666.5 682.1 C 653.6 691.2 640.2 700 626.6 708.1 C 613 716.3 599 723.9 584.8 731 C 570.7 738 556.3 744.5 541.9 750.3 C 527.5 756.1 512.9 761.3 498.5 765.7 C 484.1 770.2 469.6 774 455.4 777 C 441.2 780.1 427.1 782.4 413.3 784 C 399.6 785.5 386 786.4 372.9 786.4 C 359.8 786.4 347 785.7 334.9 784.2 C 322.7 782.7 310.9 780.4 299.8 777.3 C 288.7 774.2 278.2 770.4 268.4 765.8 C 258.7 761.1 245.8 752.3 241.3 749.6 L 260.1 722.7 C 263.8 724.5 274.3 730.7 282.3 733.9 C 290.4 737.1 299.2 739.8 308.6 741.8 C 318 743.8 328.1 745.3 338.7 746 C 349.3 746.8 360.5 747 372 746.4 C 383.6 745.9 395.7 744.7 408 742.9 C 420.3 741.1 433.1 738.6 446 735.5 C 458.8 732.3 472 728.5 485.2 724.2 C 498.4 719.8 511.8 714.8 525.1 709.2 C 538.3 703.7 551.6 697.5 564.7 690.9 C 577.8 684.3 590.8 677.1 603.5 669.5 C 616.2 661.9 628.7 653.8 640.7 645.4 C 652.7 637 664.4 628.2 675.6 619.1 C 686.7 610 697.5 600.6 707.6 591 C 717.7 581.4 727.3 571.6 736.2 561.7 C 745 551.8 753.3 541.7 760.8 531.7 C 768.2 521.6 775 511.5 781 501.5 C 786.9 491.6 792.1 481.6 796.5 471.9 C 800.8 462.2 804.4 452.6 807.1 443.3 C 809.8 434.1 811.6 425 812.7 416.3 C 813.7 407.7 813.9 399.3 813.4 391.3 C 812.8 383.4 811.4 375.8 809.3 368.6 C 807.1 361.4 804.2 354.6 800.5 348.2 C 796.8 341.8 792.2 335.8 786.9 330.2 C 781.6 324.6 771.5 317.4 768.4 314.8 Z'

export function BrandMark({ size = 28 }: { size?: number }) {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, '')
  const id = (name: string) => `${uid}-${name}`

  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width={size}
      height={size}
      viewBox="96 96 832 832"
      fill="none"
      role="img"
      aria-label="易拓·Work"
      style={{ width: size, height: size, flexShrink: 0, display: 'block' }}
    >
      <defs>
        <clipPath id={id('tileClip')}>
          <path d={SQUIRCLE_PATH} />
        </clipPath>

        <mask id={id('orbitMask')} maskUnits="userSpaceOnUse" x="96" y="96" width="832" height="832">
          <rect x="96" y="96" width="832" height="832" fill="#FFFFFF" />
          <circle cx="775.2" cy="303.9" r="43" fill="#000000" />
          <circle cx="250.7" cy="736.1" r="41" fill="#000000" />
          <circle cx="671" cy="651" r="41" fill="#000000" />
        </mask>

        <linearGradient id={id('bgBase')} x1="140" y1="910" x2="880" y2="108" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#08193B" />
          <stop offset="36%" stopColor="#0F3173" />
          <stop offset="72%" stopColor="#1951BD" />
          <stop offset="100%" stopColor="#2978F0" />
        </linearGradient>

        <radialGradient
          id={id('skyBloom')}
          cx="0"
          cy="0"
          r="1"
          gradientUnits="userSpaceOnUse"
          gradientTransform="translate(812 188) rotate(134) scale(640 520)"
        >
          <stop offset="0%" stopColor="#62BCFF" stopOpacity="0.46" />
          <stop offset="46%" stopColor="#2876F0" stopOpacity="0.16" />
          <stop offset="100%" stopColor="#174BB0" stopOpacity="0" />
        </radialGradient>

        <radialGradient
          id={id('indigoDepth')}
          cx="0"
          cy="0"
          r="1"
          gradientUnits="userSpaceOnUse"
          gradientTransform="translate(240 250) rotate(36) scale(480 400)"
        >
          <stop offset="0%" stopColor="#4A5CF0" stopOpacity="0.24" />
          <stop offset="62%" stopColor="#22389A" stopOpacity="0.06" />
          <stop offset="100%" stopColor="#0D2258" stopOpacity="0" />
        </radialGradient>

        <radialGradient
          id={id('abyssDepth')}
          cx="0"
          cy="0"
          r="1"
          gradientUnits="userSpaceOnUse"
          gradientTransform="translate(190 860) rotate(-28) scale(480 390)"
        >
          <stop offset="0%" stopColor="#05102C" stopOpacity="0.34" />
          <stop offset="65%" stopColor="#081A42" stopOpacity="0.10" />
          <stop offset="100%" stopColor="#081A42" stopOpacity="0" />
        </radialGradient>

        <radialGradient id={id('starAura')} cx="504" cy="480" r="325" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#A6DCFF" stopOpacity="0.36" />
          <stop offset="44%" stopColor="#3E88FA" stopOpacity="0.14" />
          <stop offset="100%" stopColor="#1D4ED8" stopOpacity="0" />
        </radialGradient>

        <radialGradient id={id('topSheen')} cx="512" cy="96" r="440" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#FFFFFF" stopOpacity="0.15" />
          <stop offset="55%" stopColor="#BCE0FF" stopOpacity="0.03" />
          <stop offset="100%" stopColor="#FFFFFF" stopOpacity="0" />
        </radialGradient>

        <linearGradient id={id('rimStroke')} x1="512" y1="96" x2="512" y2="928" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#E0F2FF" stopOpacity="0.58" />
          <stop offset="28%" stopColor="#A0D0FF" stopOpacity="0.24" />
          <stop offset="72%" stopColor="#6CA8FF" stopOpacity="0.14" />
          <stop offset="100%" stopColor="#B0D8FF" stopOpacity="0.24" />
        </linearGradient>

        <linearGradient id={id('backOrbitGrad')} x1="210" y1="690" x2="780" y2="270" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#AED9FF" stopOpacity="0.60" />
          <stop offset="48%" stopColor="#86BFFF" stopOpacity="0.32" />
          <stop offset="100%" stopColor="#D8EFFF" stopOpacity="0.64" />
        </linearGradient>

        <radialGradient id={id('starFill')} cx="474" cy="435" r="295" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#FFFFFF" />
          <stop offset="62%" stopColor="#F8FBFF" />
          <stop offset="100%" stopColor="#DCEEFF" />
        </radialGradient>

        <linearGradient id={id('frontOrbitGrad')} x1="230" y1="720" x2="800" y2="280" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#BCE7FF" stopOpacity="0.92" />
          <stop offset="30%" stopColor="#FFFFFF" stopOpacity="0.99" />
          <stop offset="70%" stopColor="#F2F9FF" stopOpacity="0.99" />
          <stop offset="100%" stopColor="#CEE9FF" stopOpacity="0.93" />
        </linearGradient>

        <radialGradient id={id('glowClaude')} cx="775.2" cy="303.9" r="78" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#FF944D" stopOpacity="0.48" />
          <stop offset="52%" stopColor="#F27234" stopOpacity="0.15" />
          <stop offset="100%" stopColor="#F27234" stopOpacity="0" />
        </radialGradient>
        <linearGradient id={id('orbClaude')} x1="744.2" y1="272.9" x2="806.2" y2="334.9" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#FFC08A" />
          <stop offset="46%" stopColor="#F68042" />
          <stop offset="100%" stopColor="#CC5228" />
        </linearGradient>

        <radialGradient id={id('glowCodex')} cx="250.7" cy="736.1" r="74" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#2CECB9" stopOpacity="0.48" />
          <stop offset="52%" stopColor="#10BA8E" stopOpacity="0.15" />
          <stop offset="100%" stopColor="#10BA8E" stopOpacity="0" />
        </radialGradient>
        <linearGradient id={id('orbCodex')} x1="221.7" y1="707.1" x2="279.7" y2="765.1" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#7CFFE2" />
          <stop offset="46%" stopColor="#1AD4A3" />
          <stop offset="100%" stopColor="#0A9470" />
        </linearGradient>

        <radialGradient id={id('glowDeepSeek')} cx="671" cy="651" r="74" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#6FD4FF" stopOpacity="0.54" />
          <stop offset="52%" stopColor="#3A9EFF" stopOpacity="0.17" />
          <stop offset="100%" stopColor="#3A9EFF" stopOpacity="0" />
        </radialGradient>
        <linearGradient id={id('orbDeepSeek')} x1="642" y1="622" x2="700" y2="680" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#C8F0FF" />
          <stop offset="46%" stopColor="#4DC0FF" />
          <stop offset="100%" stopColor="#2178F2" />
        </linearGradient>
      </defs>

      <g clipPath={`url(#${id('tileClip')})`}>
        <path d={SQUIRCLE_PATH} fill={`url(#${id('bgBase')})`} />
        <path d={SQUIRCLE_PATH} fill={`url(#${id('skyBloom')})`} />
        <path d={SQUIRCLE_PATH} fill={`url(#${id('indigoDepth')})`} />
        <path d={SQUIRCLE_PATH} fill={`url(#${id('abyssDepth')})`} />
        <path d={SQUIRCLE_PATH} fill={`url(#${id('topSheen')})`} />

        <circle cx="504" cy="480" r="325" fill={`url(#${id('starAura')})`} />

        <g mask={`url(#${id('orbitMask')})`}>
          <path d={BACK_ORBIT_PATH} fill={`url(#${id('backOrbitGrad')})`} />
        </g>

        <path d={STAR_PATH} fill={`url(#${id('starFill')})`} />

        <g mask={`url(#${id('orbitMask')})`}>
          <path d={FRONT_ORBIT_PATH} fill={`url(#${id('frontOrbitGrad')})`} />
        </g>

        <circle cx="775.2" cy="303.9" r="78" fill={`url(#${id('glowClaude')})`} />
        <circle cx="250.7" cy="736.1" r="74" fill={`url(#${id('glowCodex')})`} />
        <circle cx="671" cy="651" r="74" fill={`url(#${id('glowDeepSeek')})`} />

        <circle cx="775.2" cy="303.9" r="31" fill={`url(#${id('orbClaude')})`} />
        <circle cx="775.2" cy="303.9" r="29.8" fill="none" stroke="#FFE9D6" strokeOpacity="0.46" strokeWidth="2.4" />

        <circle cx="250.7" cy="736.1" r="29" fill={`url(#${id('orbCodex')})`} />
        <circle cx="250.7" cy="736.1" r="27.8" fill="none" stroke="#D1FFF4" strokeOpacity="0.46" strokeWidth="2.4" />

        <circle cx="671" cy="651" r="29" fill={`url(#${id('orbDeepSeek')})`} />
        <circle cx="671" cy="651" r="27.8" fill="none" stroke="#E5F8FF" strokeOpacity="0.54" strokeWidth="2.4" />

        <path d={SQUIRCLE_INNER_PATH} fill="none" stroke={`url(#${id('rimStroke')})`} strokeWidth="3" />
      </g>
    </svg>
  )
}

# Terrain lighting

The Simple and Advanced modes use the same terrain shader. They differ in how
the main directional-light direction is chosen, not in the lighting pipeline.

## Pipeline

```text
Terrain texture or one fixed fallback color
  ├─ Sentinel no-data replacement and color adjustment, when applicable
  └─ slope overlay, when enabled
        │
        ▼
Atmospheric ambient reflection
        │
        ├─ Main directional sun (casts shadows in Advanced mode)
        └─ Opposing fill sun (fixed at 25% by default; never casts shadows)
                 │
                 ▼
Shadow-lift color correction
        │
        ▼
Three.js scene fog
        │
        ▼
Terrain fragment color
```

In shader terms:

```text
sunlight = smoothstep(-0.1, 0.1, sunDirection.z) * max(sunDirection.z, 0)
key = sunlight * max(dot(normal, sunDirection), 0) * sunIntensity
fill = sunlight * max(dot(normal, oppositeSunDirection), 0) * sunIntensity * fillRatio
ambient = skyColor * ambientReflection * hemisphere
lighting = ambient + keyWithOptionalShadow + fill
```

The fill sun has the same elevation as the main sun and an azimuth 180 degrees
opposite. It softens the dark side of the terrain without changing the
direction of the cast shadows. Both directional terms are additionally scaled
by the sun's height, so the astronomical sun intensity follows date and time.
The ambient control scales only the atmospheric sky reflection; there is no
separate constant ambient floor or ground-color fill.

The lighting controls are coefficients, not percentages of the final pixel
brightness. A coefficient of `1.0` means the full corresponding shader
multiplier. The shader adds ambient, direct, and opposing-fill contributions,
so their combined value can exceed `1.0`; the displayed color can then clip at
white. In particular, an opposing-fill coefficient of `1.0` means a multiplier
equal to the main light before the surface-angle factor, not a guarantee of
100% final brightness. The direct-light term is affected by shadows; opposing
fill and ambient are not.

There is no separate relief multiplier or snow/rock slope classification.
Terrain normals produce relief through the two directional lights. Pixels
without a usable terrain texture use one fixed brown fallback color.

## Modes and controls

### Simple

- Selects a fixed East or West main-light direction at a 45-degree elevation.
- Defaults to West.
- Uses the main-light intensity control.
- Uses the current atmospheric reflection and opposing-fill values; their
  controls are only shown in Advanced mode.
- Does not enable shadow maps.

### Advanced

The main light direction can be either:

- **Date / time**: calculates the sun direction for the selected date and time.
- **Manual**: exposes azimuth (0–360 degrees) and elevation (0–90 degrees).

Advanced controls expose ambient-reflection intensity and the opposing-fill
ratio. When the direction is manual, the main-light intensity is adjustable;
when using date/time, the sun's height controls it and the intensity slider is
hidden. Shadow activation, shadow lift, and fog are also adjustable.

Azimuth is measured clockwise from North: 0° is North, 90° East, 180° South,
and 270° West. In the terrain's world coordinates, +X is East, +Y is North,
and +Z is up.

## Coefficients and fixed values

- Main-light intensity, ambient reflection, opposing fill, shadow lift, and
  fog use coefficients from `0.00` to `1.00`. These coefficients are not
  normalized against each other or capped to a combined total of `1.00`.
- Simple mode and manual direction default to a main-light coefficient of
  `0.75`. Ambient reflection and opposing fill both default to `0.25`.
  In date/time mode, the main-light control is hidden and the sun's elevation
  scales the direct and fill terms instead.
- Shadow lift maps its coefficient to the existing shader factor `1 + c`:
  `0.00` applies no lift; `1.00` is the maximum lift.
- Fog maps its coefficient to a density range of `0–0.5` per kilometre. The
  default coefficient `0.10` gives the existing density of `0.05` per kilometre.
- Light and terrain colors are fixed in code, not exposed in the GUI.
- The shadow camera follows the point ahead of the view and snaps it to the
  light-space texel grid to reduce shadow swimming. Its 30 km square coverage
  is rendered to a 2048 × 2048 map (about 14.6 m per texel), so snapping can
  still cause discrete shifts of up to roughly one texel. Increasing coverage
  reduces terrain detail; shadow radius changes edge softness, not coverage.

## Implementation

- Shared shader and lighting uniforms: `src/layers.js`.
- Direction selection, sun positioning, fog, and shadow activation:
  `src/environment.js`.
- Controls and their coefficient mappings: `src/ui.js` and `index.html`.

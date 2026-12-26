//!HOOK LUMA
//!BIND HOOKED
//!DESC MobileTV gentle luma detail
vec4 hook() {
    vec4 c = HOOKED_tex(HOOKED_pos);
    float n = HOOKED_texOff(vec2(0.0,-1.0)).r;
    float s = HOOKED_texOff(vec2(0.0,1.0)).r;
    float e = HOOKED_texOff(vec2(1.0,0.0)).r;
    float w = HOOKED_texOff(vec2(-1.0,0.0)).r;
    float lo = min(c.r, min(min(n,s),min(e,w)));
    float hi = max(c.r, max(max(n,s),max(e,w)));
    float detail = c.r - 0.25 * (n + s + e + w);
    float strength = 0.76 * smoothstep(0.015, 0.075, hi-lo) * (1.0 - 0.65*smoothstep(0.30,0.70,hi-lo));
    float amount = 0.032 * (strength * detail) / (0.032 + abs(strength * detail));
    c.r = clamp(c.r + amount, max(0.0,lo-0.012), min(1.0,hi+0.012));
    return c;
}

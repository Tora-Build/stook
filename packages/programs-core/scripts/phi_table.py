#!/usr/bin/env python3
"""Print the combo pricer's normal CDF table, PHI_E9[j] = round(Phi(j/16) * 1e9)
for j = 0..=96, as a Rust constant and as a TypeScript constant.

The same numbers go into math/combo.rs and the SDK's ladder/combo.ts, so the
two sides price a combo to the base unit. Run:

    python3 packages/programs-core/scripts/phi_table.py
"""
from decimal import Decimal, getcontext, ROUND_HALF_EVEN

getcontext().prec = 50
PI = Decimal("3.14159265358979323846264338327950288419716939937510")


def phi_cdf(z: Decimal) -> Decimal:
    # Phi(z) = 1/2 + phi(z) * sum z^(2n+1) / (1*3*...*(2n+1)), exact to 50 digits for z <= 6.
    term = z
    total = z
    n = 0
    while True:
        n += 1
        term = term * z * z / (2 * n + 1)
        total += term
        if abs(term) < Decimal(10) ** -45:
            break
    pdf = (-(z * z) / 2).exp() / (2 * PI).sqrt()
    return Decimal("0.5") + pdf * total


def table():
    out = []
    for j in range(97):
        v = phi_cdf(Decimal(j) / 16) * Decimal(10) ** 9
        out.append(int(v.quantize(Decimal(1), rounding=ROUND_HALF_EVEN)))
    return out


def rows(vals, per=8):
    return [", ".join(str(v) for v in vals[i:i + per]) for i in range(0, len(vals), per)]


if __name__ == "__main__":
    t = table()
    print("// Rust (math/combo.rs)")
    print("pub const PHI_E9: [u32; 97] = [")
    for r in rows(t):
        print(f"    {r},")
    print("];")
    print()
    print("// TypeScript (sdk-solana/src/ladder/combo.ts)")
    print("export const PHI_E9: readonly number[] = [")
    for r in rows(t):
        print(f"  {r},")
    print("];")

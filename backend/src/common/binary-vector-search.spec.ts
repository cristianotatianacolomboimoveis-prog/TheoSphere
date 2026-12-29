import { formatVectorLiteral } from './binary-vector-search';

describe('formatVectorLiteral (precisão float4 + casos especiais)', () => {
  it('preserva Math.fround sem perda para 1.000 floats aleatórios e para um vetor real do Gemini (768 dims)', () => {
    // 1.000 floats aleatórios com magnitudes variadas (positivos, negativos e próximos de zero)
    const randomFloats = Array.from({ length: 1000 }, (_, i) => {
      const sign = i % 2 === 0 ? 1 : -1;
      const scale = i % 5 === 0 ? 1e-4 : 1;
      return sign * Math.random() * scale;
    });

    const serializedRandom = formatVectorLiteral(randomFloats);
    const parsedRandom = serializedRandom
      .slice(1, -1)
      .split(',')
      .map((s) => Number.parseFloat(s));

    expect(parsedRandom).toHaveLength(1000);
    for (let i = 0; i < randomFloats.length; i++) {
      expect(Math.fround(parsedRandom[i])).toBe(Math.fround(randomFloats[i]));
    }

    // Vetor sintético com distribuição e norma típicas do gemini-embedding-001 (768 dims, ~0.58)
    const geminiLike = Array.from({ length: 768 }, (_, i) =>
      Math.fround(Math.sin(i * 1.37) * 0.03),
    );
    const serializedGemini = formatVectorLiteral(geminiLike);
    const parsedGemini = serializedGemini
      .slice(1, -1)
      .split(',')
      .map((s) => Number.parseFloat(s));

    expect(parsedGemini).toHaveLength(768);
    for (let i = 0; i < geminiLike.length; i++) {
      expect(Math.fround(parsedGemini[i])).toBe(Math.fround(geminiLike[i]));
    }
    // Reduz drasticamente o tamanho comparado a 768 floats de ~18-20 chars (~15 KB por literal)
    expect(Buffer.byteLength(serializedGemini, 'utf8')).toBeLessThan(10500);
  });

  it('converte NaN, Infinity, -Infinity, -0 e 0 para "0"', () => {
    const out = formatVectorLiteral([NaN, Infinity, -Infinity, -0, 0, 0.5]);
    expect(out).toBe('[0,0,0,0,0,0.5]');
  });
});

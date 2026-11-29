using System;
using System.Collections.Generic;
using System.Text;

namespace CursorCast.Ui
{
    public enum QrEccLevel
    {
        Low = 0,
        Medium = 1
    }

    /// <summary>
    /// Pure C# 7.3, zero-dependency ISO/IEC 18004 QR Code generator (Byte Mode, Versions 1..15, ECC Level L &amp; M).
    /// Does not depend on System.Drawing so it can be unit-tested on .NET Core / macOS as well as .NET Framework 4.8.
    /// </summary>
    public static class QrCode
    {
        private const int MinVersion = 1;
        private const int MaxVersion = 15;

        private struct VersionSpec
        {
            public readonly int TotalCodewords;
            public readonly int EcCodewordsPerBlock;
            public readonly int Group1Blocks;
            public readonly int Group1DataCodewords;
            public readonly int Group2Blocks;
            public readonly int Group2DataCodewords;

            public int DataCodewords
            {
                get { return Group1Blocks * Group1DataCodewords + Group2Blocks * Group2DataCodewords; }
            }

            public VersionSpec(int totalCw, int ecPerBlk, int g1Blks, int g1Data, int g2Blks, int g2Data)
            {
                TotalCodewords = totalCw;
                EcCodewordsPerBlock = ecPerBlk;
                Group1Blocks = g1Blks;
                Group1DataCodewords = g1Data;
                Group2Blocks = g2Blks;
                Group2DataCodewords = g2Data;
            }
        }

        // ISO/IEC 18004 Table 9: Versions 1..15, ECC Level L (index 0 unused)
        private static readonly VersionSpec[] SpecsL = new VersionSpec[]
        {
            default(VersionSpec),
            new VersionSpec(26,  7,  1, 19,  0, 0),   // V1
            new VersionSpec(44,  10, 1, 34,  0, 0),   // V2
            new VersionSpec(70,  15, 1, 55,  0, 0),   // V3
            new VersionSpec(100, 20, 1, 80,  0, 0),   // V4
            new VersionSpec(134, 26, 1, 108, 0, 0),   // V5
            new VersionSpec(172, 18, 2, 68,  0, 0),   // V6
            new VersionSpec(196, 20, 2, 78,  0, 0),   // V7
            new VersionSpec(242, 24, 2, 97,  0, 0),   // V8
            new VersionSpec(292, 30, 2, 116, 0, 0),   // V9
            new VersionSpec(346, 18, 2, 68,  2, 69),  // V10
            new VersionSpec(404, 20, 4, 81,  0, 0),   // V11
            new VersionSpec(466, 24, 2, 92,  2, 93),  // V12
            new VersionSpec(532, 26, 4, 107, 0, 0),   // V13
            new VersionSpec(581, 30, 3, 115, 1, 116), // V14
            new VersionSpec(655, 22, 5, 87,  1, 88),  // V15
        };

        // ISO/IEC 18004 Table 9: Versions 1..15, ECC Level M (index 0 unused)
        private static readonly VersionSpec[] SpecsM = new VersionSpec[]
        {
            default(VersionSpec),
            new VersionSpec(26,  10, 1, 16, 0, 0),  // V1
            new VersionSpec(44,  16, 1, 28, 0, 0),  // V2
            new VersionSpec(70,  26, 1, 44, 0, 0),  // V3
            new VersionSpec(100, 18, 2, 32, 0, 0),  // V4
            new VersionSpec(134, 24, 2, 43, 0, 0),  // V5
            new VersionSpec(172, 16, 4, 27, 0, 0),  // V6
            new VersionSpec(196, 18, 4, 31, 0, 0),  // V7
            new VersionSpec(242, 22, 2, 38, 2, 39), // V8
            new VersionSpec(292, 22, 3, 36, 2, 37), // V9
            new VersionSpec(346, 26, 4, 43, 1, 44), // V10
            new VersionSpec(404, 30, 1, 50, 4, 51), // V11
            new VersionSpec(466, 22, 6, 36, 2, 37), // V12
            new VersionSpec(532, 22, 8, 37, 1, 38), // V13
            new VersionSpec(581, 24, 4, 40, 5, 41), // V14
            new VersionSpec(655, 24, 5, 41, 5, 42), // V15
        };

        // ISO/IEC 18004 Annex E Table E.1: Alignment pattern center coordinates for Versions 1..15
        private static readonly int[][] AlignmentCoords = new int[][]
        {
            new int[0],                      // unused
            new int[0],                      // V1
            new int[] { 6, 18 },             // V2
            new int[] { 6, 22 },             // V3
            new int[] { 6, 26 },             // V4
            new int[] { 6, 30 },             // V5
            new int[] { 6, 34 },             // V6
            new int[] { 6, 22, 38 },         // V7
            new int[] { 6, 24, 42 },         // V8
            new int[] { 6, 26, 46 },         // V9
            new int[] { 6, 28, 50 },         // V10
            new int[] { 6, 30, 54 },         // V11
            new int[] { 6, 32, 58 },         // V12
            new int[] { 6, 34, 62 },         // V13
            new int[] { 6, 26, 46, 66 },     // V14
            new int[] { 6, 26, 48, 70 },     // V15
        };

        /// <summary>
        /// Encodes UTF-8 text into a QR code boolean matrix indexed as [row, col] (i.e. [y, x]),
        /// where true represents a dark module and false represents a light module.
        /// Automatically selects the smallest QR Version (1..15) that fits the payload.
        /// </summary>
        public static bool[,] Encode(string text, QrEccLevel ecc = QrEccLevel.Low)
        {
            if (text == null)
            {
                throw new ArgumentNullException(nameof(text));
            }

            byte[] payload = Encoding.UTF8.GetBytes(text);
            VersionSpec[] specs = ecc == QrEccLevel.Medium ? SpecsM : SpecsL;

            int version = -1;
            for (int v = MinVersion; v <= MaxVersion; v++)
            {
                int ccBits = v <= 9 ? 8 : 16;
                int requiredBits = 4 + ccBits + payload.Length * 8;
                if (requiredBits <= specs[v].DataCodewords * 8)
                {
                    version = v;
                    break;
                }
            }

            if (version < 0)
            {
                throw new ArgumentException(
                    "Payload length (" + payload.Length + " UTF-8 bytes) exceeds QR Version 15 capacity.",
                    nameof(text));
            }

            VersionSpec spec = specs[version];
            byte[] dataCodewords = BuildDataCodewords(payload, version, spec.DataCodewords);
            byte[] allCodewords = AddEccAndInterleave(dataCodewords, spec);

            int size = 17 + 4 * version;
            bool[,] modules = new bool[size, size];
            bool[,] isFunction = new bool[size, size];

            DrawFunctionPatterns(modules, isFunction, version, size);
            DrawCodewords(modules, isFunction, allCodewords, size);

            int bestMask = 0;
            int minPenalty = int.MaxValue;
            for (int mask = 0; mask < 8; mask++)
            {
                ApplyMask(modules, isFunction, mask, size);
                DrawFormatBits(modules, isFunction, ecc, mask, size);
                int penalty = ComputePenaltyScore(modules, size);
                if (penalty < minPenalty)
                {
                    minPenalty = penalty;
                    bestMask = mask;
                }
                ApplyMask(modules, isFunction, mask, size); // revert mask
            }

            ApplyMask(modules, isFunction, bestMask, size);
            DrawFormatBits(modules, isFunction, ecc, bestMask, size);
            return modules;
        }

        private static byte[] BuildDataCodewords(byte[] payload, int version, int dataCodewords)
        {
            var bits = new List<bool>(dataCodewords * 8);

            // Byte mode indicator: 0100
            AppendBits(bits, 0x4, 4);

            // Character count indicator: 8 bits for V1..9, 16 bits for V10..15
            int ccBits = version <= 9 ? 8 : 16;
            AppendBits(bits, payload.Length, ccBits);

            // Payload bytes
            for (int i = 0; i < payload.Length; i++)
            {
                AppendBits(bits, payload[i], 8);
            }

            int capacityBits = dataCodewords * 8;

            // Terminator (up to 4 zero bits)
            int terminator = Math.Min(4, capacityBits - bits.Count);
            AppendBits(bits, 0, terminator);

            // Pad to byte boundary
            int padToByte = (8 - (bits.Count % 8)) % 8;
            AppendBits(bits, 0, padToByte);

            // Pad bytes: alternating 0xEC and 0x11
            byte[] padBytes = new byte[] { 0xEC, 0x11 };
            int padIndex = 0;
            while (bits.Count < capacityBits)
            {
                AppendBits(bits, padBytes[padIndex & 1], 8);
                padIndex++;
            }

            byte[] result = new byte[dataCodewords];
            for (int i = 0; i < dataCodewords; i++)
            {
                int b = 0;
                for (int bit = 0; bit < 8; bit++)
                {
                    b = (b << 1) | (bits[i * 8 + bit] ? 1 : 0);
                }
                result[i] = (byte)b;
            }
            return result;
        }

        private static void AppendBits(List<bool> bits, int value, int bitCount)
        {
            for (int i = bitCount - 1; i >= 0; i--)
            {
                bits.Add(((value >> i) & 1) != 0);
            }
        }

        private static byte[] AddEccAndInterleave(byte[] data, VersionSpec spec)
        {
            int totalBlocks = spec.Group1Blocks + spec.Group2Blocks;
            byte[][] dataBlocks = new byte[totalBlocks][];
            byte[][] ecBlocks = new byte[totalBlocks][];

            byte[] rsGen = ComputeRsGenerator(spec.EcCodewordsPerBlock);

            int offset = 0;
            int maxDataLen = 0;
            for (int b = 0; b < totalBlocks; b++)
            {
                int blockLen = b < spec.Group1Blocks ? spec.Group1DataCodewords : spec.Group2DataCodewords;
                if (blockLen > maxDataLen)
                {
                    maxDataLen = blockLen;
                }
                byte[] block = new byte[blockLen];
                Buffer.BlockCopy(data, offset, block, 0, blockLen);
                offset += blockLen;

                dataBlocks[b] = block;
                ecBlocks[b] = ComputeRsRemainder(block, rsGen);
            }

            byte[] result = new byte[spec.TotalCodewords];
            int idx = 0;

            for (int i = 0; i < maxDataLen; i++)
            {
                for (int b = 0; b < totalBlocks; b++)
                {
                    if (i < dataBlocks[b].Length)
                    {
                        result[idx++] = dataBlocks[b][i];
                    }
                }
            }

            for (int i = 0; i < spec.EcCodewordsPerBlock; i++)
            {
                for (int b = 0; b < totalBlocks; b++)
                {
                    result[idx++] = ecBlocks[b][i];
                }
            }

            return result;
        }

        private static byte[] ComputeRsGenerator(int degree)
        {
            byte[] poly = new byte[degree];
            poly[degree - 1] = 1;
            byte root = 1;
            for (int i = 0; i < degree; i++)
            {
                for (int j = 0; j < degree; j++)
                {
                    poly[j] = GfMul(poly[j], root);
                    if (j + 1 < degree)
                    {
                        poly[j] ^= poly[j + 1];
                    }
                }
                root = GfMul(root, 0x02);
            }
            return poly;
        }

        private static byte[] ComputeRsRemainder(byte[] data, byte[] generator)
        {
            int degree = generator.Length;
            byte[] rem = new byte[degree];
            for (int i = 0; i < data.Length; i++)
            {
                byte factor = (byte)(data[i] ^ rem[0]);
                Buffer.BlockCopy(rem, 1, rem, 0, degree - 1);
                rem[degree - 1] = 0;
                for (int j = 0; j < degree; j++)
                {
                    rem[j] ^= GfMul(generator[j], factor);
                }
            }
            return rem;
        }

        // Multiplication in GF(2^8) modulo x^8 + x^4 + x^3 + x^2 + 1 (0x11D)
        private static byte GfMul(byte x, byte y)
        {
            int z = 0;
            for (int i = 7; i >= 0; i--)
            {
                z = (z << 1) ^ ((z >> 7) * 0x11D);
                z ^= ((y >> i) & 1) * x;
            }
            return (byte)z;
        }

        private static void DrawFunctionPatterns(bool[,] modules, bool[,] isFunction, int version, int size)
        {
            // Timing patterns
            for (int i = 0; i < size; i++)
            {
                SetFunctionModule(modules, isFunction, 6, i, (i & 1) == 0);
                SetFunctionModule(modules, isFunction, i, 6, (i & 1) == 0);
            }

            // Three Finder patterns + separators
            DrawFinderPattern(modules, isFunction, 3, 3, size);
            DrawFinderPattern(modules, isFunction, 3, size - 4, size);
            DrawFinderPattern(modules, isFunction, size - 4, 3, size);

            // Alignment patterns
            int[] coords = AlignmentCoords[version];
            int count = coords.Length;
            for (int i = 0; i < count; i++)
            {
                for (int j = 0; j < count; j++)
                {
                    if ((i == 0 && j == 0) || (i == 0 && j == count - 1) || (i == count - 1 && j == 0))
                    {
                        continue;
                    }
                    DrawAlignmentPattern(modules, isFunction, coords[i], coords[j]);
                }
            }

            // Reserve format info areas (actual bits written after mask selection)
            DrawFormatBits(modules, isFunction, QrEccLevel.Low, 0, size);

            // Version info for Version >= 7
            if (version >= 7)
            {
                DrawVersionBits(modules, isFunction, version, size);
            }
        }

        private static void DrawFinderPattern(bool[,] modules, bool[,] isFunction, int centerRow, int centerCol, int size)
        {
            for (int dy = -4; dy <= 4; dy++)
            {
                for (int dx = -4; dx <= 4; dx++)
                {
                    int r = centerRow + dy;
                    int c = centerCol + dx;
                    if (r < 0 || r >= size || c < 0 || c >= size)
                    {
                        continue;
                    }
                    int dist = Math.Max(Math.Abs(dy), Math.Abs(dx));
                    bool dark = dist != 2 && dist != 4;
                    SetFunctionModule(modules, isFunction, r, c, dark);
                }
            }
        }

        private static void DrawAlignmentPattern(bool[,] modules, bool[,] isFunction, int centerRow, int centerCol)
        {
            for (int dy = -2; dy <= 2; dy++)
            {
                for (int dx = -2; dx <= 2; dx++)
                {
                    int dist = Math.Max(Math.Abs(dy), Math.Abs(dx));
                    SetFunctionModule(modules, isFunction, centerRow + dy, centerCol + dx, dist != 1);
                }
            }
        }

        private static void DrawFormatBits(bool[,] modules, bool[,] isFunction, QrEccLevel ecc, int mask, int size)
        {
            // ECC format indicator: L = 01 (1), M = 00 (0)
            int ecBits = ecc == QrEccLevel.Low ? 1 : 0;
            int data = (ecBits << 3) | mask;
            int rem = data;
            for (int i = 0; i < 10; i++)
            {
                rem = (rem << 1) ^ (((rem >> 9) & 1) * 0x537);
            }
            int bits = ((data << 10) | rem) ^ 0x5412;

            // First copy around top-left finder
            for (int i = 0; i <= 5; i++)
            {
                SetFunctionModule(modules, isFunction, i, 8, ((bits >> i) & 1) != 0);
            }
            SetFunctionModule(modules, isFunction, 7, 8, ((bits >> 6) & 1) != 0);
            SetFunctionModule(modules, isFunction, 8, 8, ((bits >> 7) & 1) != 0);
            SetFunctionModule(modules, isFunction, 8, 7, ((bits >> 8) & 1) != 0);
            for (int i = 9; i < 15; i++)
            {
                SetFunctionModule(modules, isFunction, 8, 14 - i, ((bits >> i) & 1) != 0);
            }

            // Second copy around top-right and bottom-left finders
            for (int i = 0; i < 8; i++)
            {
                SetFunctionModule(modules, isFunction, 8, size - 1 - i, ((bits >> i) & 1) != 0);
            }
            for (int i = 8; i < 15; i++)
            {
                SetFunctionModule(modules, isFunction, size - 15 + i, 8, ((bits >> i) & 1) != 0);
            }

            // Always-dark module at (size - 8, 8)
            SetFunctionModule(modules, isFunction, size - 8, 8, true);
        }

        private static void DrawVersionBits(bool[,] modules, bool[,] isFunction, int version, int size)
        {
            int rem = version;
            for (int i = 0; i < 12; i++)
            {
                rem = (rem << 1) ^ (((rem >> 11) & 1) * 0x1F25);
            }
            int bits = (version << 12) | rem;

            for (int i = 0; i < 18; i++)
            {
                bool dark = ((bits >> i) & 1) != 0;
                int a = size - 11 + (i % 3);
                int b = i / 3;
                SetFunctionModule(modules, isFunction, a, b, dark);
                SetFunctionModule(modules, isFunction, b, a, dark);
            }
        }

        private static void SetFunctionModule(bool[,] modules, bool[,] isFunction, int row, int col, bool dark)
        {
            modules[row, col] = dark;
            isFunction[row, col] = true;
        }

        private static void DrawCodewords(bool[,] modules, bool[,] isFunction, byte[] data, int size)
        {
            int bitIndex = 0;
            int totalBits = data.Length * 8;

            for (int right = size - 1; right >= 1; right -= 2)
            {
                if (right == 6)
                {
                    right = 5;
                }

                for (int vert = 0; vert < size; vert++)
                {
                    bool upward = ((right + 1) & 2) == 0;
                    int row = upward ? (size - 1 - vert) : vert;

                    for (int j = 0; j < 2; j++)
                    {
                        int col = right - j;
                        if (!isFunction[row, col])
                        {
                            bool dark = false;
                            if (bitIndex < totalBits)
                            {
                                dark = ((data[bitIndex >> 3] >> (7 - (bitIndex & 7))) & 1) != 0;
                                bitIndex++;
                            }
                            modules[row, col] = dark;
                        }
                    }
                }
            }
        }

        private static void ApplyMask(bool[,] modules, bool[,] isFunction, int mask, int size)
        {
            for (int r = 0; r < size; r++)
            {
                for (int c = 0; c < size; c++)
                {
                    if (isFunction[r, c])
                    {
                        continue;
                    }

                    bool invert;
                    switch (mask)
                    {
                        case 0: invert = (r + c) % 2 == 0; break;
                        case 1: invert = r % 2 == 0; break;
                        case 2: invert = c % 3 == 0; break;
                        case 3: invert = (r + c) % 3 == 0; break;
                        case 4: invert = ((r / 2) + (c / 3)) % 2 == 0; break;
                        case 5: invert = ((r * c) % 2) + ((r * c) % 3) == 0; break;
                        case 6: invert = (((r * c) % 2) + ((r * c) % 3)) % 2 == 0; break;
                        case 7: invert = (((r + c) % 2) + ((r * c) % 3)) % 2 == 0; break;
                        default: invert = false; break;
                    }

                    if (invert)
                    {
                        modules[r, c] = !modules[r, c];
                    }
                }
            }
        }

        private static int ComputePenaltyScore(bool[,] modules, int size)
        {
            int penalty = 0;

            // Rule 1: Adjacent modules in row/column in same color (>= 5)
            for (int r = 0; r < size; r++)
            {
                bool runColor = modules[r, 0];
                int runLen = 1;
                for (int c = 1; c < size; c++)
                {
                    if (modules[r, c] == runColor)
                    {
                        runLen++;
                    }
                    else
                    {
                        if (runLen >= 5) penalty += 3 + (runLen - 5);
                        runColor = modules[r, c];
                        runLen = 1;
                    }
                }
                if (runLen >= 5) penalty += 3 + (runLen - 5);
            }

            for (int c = 0; c < size; c++)
            {
                bool runColor = modules[0, c];
                int runLen = 1;
                for (int r = 1; r < size; r++)
                {
                    if (modules[r, c] == runColor)
                    {
                        runLen++;
                    }
                    else
                    {
                        if (runLen >= 5) penalty += 3 + (runLen - 5);
                        runColor = modules[r, c];
                        runLen = 1;
                    }
                }
                if (runLen >= 5) penalty += 3 + (runLen - 5);
            }

            // Rule 2: 2x2 blocks of same color
            for (int r = 0; r < size - 1; r++)
            {
                for (int c = 0; c < size - 1; c++)
                {
                    bool color = modules[r, c];
                    if (modules[r, c + 1] == color
                        && modules[r + 1, c] == color
                        && modules[r + 1, c + 1] == color)
                    {
                        penalty += 3;
                    }
                }
            }

            // Rule 3: Finder-like 1:1:3:1:1 patterns with 4 light modules on either side
            for (int r = 0; r < size; r++)
            {
                for (int c = 0; c <= size - 11; c++)
                {
                    if (MatchesFinderLikeRow(modules, r, c))
                    {
                        penalty += 40;
                    }
                }
            }

            for (int c = 0; c < size; c++)
            {
                for (int r = 0; r <= size - 11; r++)
                {
                    if (MatchesFinderLikeCol(modules, r, c))
                    {
                        penalty += 40;
                    }
                }
            }

            // Rule 4: Balance of dark and light modules
            int darkCount = 0;
            for (int r = 0; r < size; r++)
            {
                for (int c = 0; c < size; c++)
                {
                    if (modules[r, c]) darkCount++;
                }
            }
            int total = size * size;
            int k = Math.Abs(darkCount * 20 - total * 10) / total;
            penalty += k * 10;

            return penalty;
        }

        private static bool MatchesFinderLikeRow(bool[,] m, int r, int c)
        {
            // 10111010000
            bool p1 = m[r, c] && !m[r, c + 1] && m[r, c + 2] && m[r, c + 3] && m[r, c + 4]
                && !m[r, c + 5] && m[r, c + 6] && !m[r, c + 7] && !m[r, c + 8] && !m[r, c + 9] && !m[r, c + 10];
            if (p1) return true;
            // 00001011101
            return !m[r, c] && !m[r, c + 1] && !m[r, c + 2] && !m[r, c + 3] && m[r, c + 4]
                && !m[r, c + 5] && m[r, c + 6] && m[r, c + 7] && m[r, c + 8] && !m[r, c + 9] && m[r, c + 10];
        }

        private static bool MatchesFinderLikeCol(bool[,] m, int r, int c)
        {
            // 10111010000
            bool p1 = m[r, c] && !m[r + 1, c] && m[r + 2, c] && m[r + 3, c] && m[r + 4, c]
                && !m[r + 5, c] && m[r + 6, c] && !m[r + 7, c] && !m[r + 8, c] && !m[r + 9, c] && !m[r + 10, c];
            if (p1) return true;
            // 00001011101
            return !m[r, c] && !m[r + 1, c] && !m[r + 2, c] && !m[r + 3, c] && m[r + 4, c]
                && !m[r + 5, c] && m[r + 6, c] && m[r + 7, c] && m[r + 8, c] && !m[r + 9, c] && m[r + 10, c];
        }
    }
}

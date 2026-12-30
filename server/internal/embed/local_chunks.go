// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package embed

import (
	"context"
	"errors"
	"math"
	"strings"
	"unicode/utf8"
)

// LocalBGE identifies the model shipped by the single-user Docker stack.
func (p *Provider) LocalBGE() bool { return p.model == "bge-small-en-v1.5-q8_0" }

// The bundled BGE model accepts 512 tokens, including special tokens. The
// local server rejects the entire request with HTTP 500 for one long input.
// Use a conservative UTF-8 byte bound and keep all text in the source row.
const localPieceBytes = 480

func localPiece(text string) string {
	if len(text) <= localPieceBytes {
		return text
	}
	end := localPieceBytes
	for !utf8.RuneStart(text[end]) {
		end--
	}
	if i := strings.LastIndexAny(text[:end], " \t\n"); i >= localPieceBytes*3/4 {
		end = i + 1
	}
	return text[:end]
}

// Stream bounded groups through the provider. Length weighting keeps a short
// final fragment from counting as much as a full chunk. Normalize once per
// original input, preserving the indexer's one-to-one mapping.
func (p *Provider) embedLocalChunks(ctx context.Context, texts []string) ([][]float32, error) {
	const batch = 32
	result := make([][]float32, len(texts))
	pieces := make([]string, 0, batch)
	owners := make([]int, 0, batch)
	dims := 0
	flush := func() error {
		vectors, err := p.embedInputs(ctx, pieces)
		if err != nil {
			return err
		}
		for i, vec := range vectors {
			if dims == 0 {
				dims = len(vec)
			}
			if dims == 0 || len(vec) != dims {
				return errors.New("invalid local embedding dimensions")
			}
			owner := owners[i]
			if result[owner] == nil {
				result[owner] = make([]float32, dims)
			}
			weight := float32(utf8.RuneCountInString(pieces[i]))
			for j, x := range vec {
				result[owner][j] += x * weight
			}
		}
		pieces, owners = pieces[:0], owners[:0]
		return nil
	}
	for i, text := range texts {
		for len(text) > 0 {
			piece := localPiece(text)
			text = text[len(piece):]
			if strings.TrimSpace(piece) == "" {
				continue
			}
			pieces = append(pieces, piece)
			owners = append(owners, i)
			if len(pieces) == batch {
				if err := flush(); err != nil {
					return nil, err
				}
			}
		}
	}
	if len(pieces) > 0 {
		if err := flush(); err != nil {
			return nil, err
		}
	}
	for _, vec := range result {
		var norm float64
		for _, x := range vec {
			norm += float64(x) * float64(x)
		}
		if norm == 0 {
			return nil, errors.New("empty local embedding")
		}
		scale := float32(1 / math.Sqrt(norm))
		for i := range vec {
			vec[i] *= scale
		}
	}
	return result, nil
}

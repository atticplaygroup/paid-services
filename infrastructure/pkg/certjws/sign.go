package certjws

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/sha256"
	"crypto/tls"
	"encoding/base64"
	"fmt"

	"github.com/lestrrat-go/jwx/v3/cert"
	"github.com/lestrrat-go/jwx/v3/jwa"
	"github.com/lestrrat-go/jwx/v3/jws"
)

type Signer struct {
	key     *ecdsa.PrivateKey
	headers jws.Headers
}

func NewSigner(chainPEM, keyPEM []byte) (*Signer, error) {
	pair, err := tls.X509KeyPair(chainPEM, keyPEM)
	if err != nil {
		return nil, err
	}
	key, ok := pair.PrivateKey.(*ecdsa.PrivateKey)
	if !ok || key.Curve != elliptic.P256() {
		return nil, fmt.Errorf("signing certificate requires an ECDSA P-256 key")
	}
	chain := new(cert.Chain)
	for _, certificate := range pair.Certificate {
		if err := chain.AddString(base64.StdEncoding.EncodeToString(certificate)); err != nil {
			return nil, err
		}
	}
	headers := jws.NewHeaders()
	if err := headers.Set(jws.X509CertChainKey, chain); err != nil {
		return nil, err
	}
	thumbprint := sha256.Sum256(pair.Certificate[0])
	if err := headers.Set(jws.X509CertThumbprintS256Key, base64.RawURLEncoding.EncodeToString(thumbprint[:])); err != nil {
		return nil, err
	}
	return &Signer{key: key, headers: headers}, nil
}

func (s *Signer) Sign(payload []byte) (string, error) {
	signed, err := jws.Sign(payload, jws.WithKey(jwa.ES256(), s.key, jws.WithProtectedHeaders(s.headers)))
	return string(signed), err
}

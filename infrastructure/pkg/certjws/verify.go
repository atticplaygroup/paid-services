package certjws

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"fmt"
	"strings"

	"github.com/atticplaygroup/paid-services/infrastructure/pkg/utils"
	"github.com/lestrrat-go/jwx/v3/jwa"
	"github.com/lestrrat-go/jwx/v3/jws"
)

// Verify validates a compact ES256 JWS signed by a leaf under the expected
// principal. The final certificate identifies the CA for this protocol.
func Verify(compact, principal string) ([]byte, error) {
	if strings.Count(compact, ".") != 2 || principal == "" {
		return nil, fmt.Errorf("a compact JWS and expected principal are required")
	}
	message, err := jws.Parse([]byte(compact))
	if err != nil || len(message.Signatures()) != 1 {
		return nil, fmt.Errorf("invalid compact JWS")
	}
	headers := message.Signatures()[0].ProtectedHeaders()
	chain, ok := headers.X509CertChain()
	if !ok || chain == nil || chain.Len() == 0 {
		return nil, fmt.Errorf("missing certificate chain")
	}
	certificates := make([]*x509.Certificate, chain.Len())
	for i := range certificates {
		encoded, _ := chain.Get(i)
		der, err := base64.StdEncoding.DecodeString(string(encoded))
		if err != nil {
			return nil, fmt.Errorf("decode certificate %d: %w", i, err)
		}
		certificates[i], err = x509.ParseCertificate(der)
		if err != nil {
			return nil, fmt.Errorf("parse certificate %d: %w", i, err)
		}
	}
	leaf := certificates[0]
	root := certificates[len(certificates)-1]
	caPrincipal, err := utils.FormatPrincipal(root.PublicKey)
	if err != nil || caPrincipal.String() != principal || !root.IsCA {
		return nil, fmt.Errorf("certificate chain does not match the expected CA principal")
	}
	leafThumbprint := sha256.Sum256(leaf.Raw)
	if thumbprint, _ := headers.X509CertThumbprintS256(); thumbprint != base64.RawURLEncoding.EncodeToString(leafThumbprint[:]) {
		return nil, fmt.Errorf("certificate thumbprint does not match the signing leaf")
	}
	if leaf.KeyUsage != 0 && leaf.KeyUsage&x509.KeyUsageDigitalSignature == 0 {
		return nil, fmt.Errorf("certificate does not allow digital signatures")
	}
	roots, intermediates := x509.NewCertPool(), x509.NewCertPool()
	roots.AddCert(root)
	for i := 1; i < len(certificates)-1; i++ {
		intermediates.AddCert(certificates[i])
	}
	if _, err := leaf.Verify(x509.VerifyOptions{Roots: roots, Intermediates: intermediates, KeyUsages: []x509.ExtKeyUsage{x509.ExtKeyUsageAny}}); err != nil {
		return nil, fmt.Errorf("verify certificate chain: %w", err)
	}
	key, ok := leaf.PublicKey.(*ecdsa.PublicKey)
	if !ok || key.Curve != elliptic.P256() {
		return nil, fmt.Errorf("ES256 requires a P-256 signing certificate")
	}
	return jws.Verify([]byte(compact), jws.WithKey(jwa.ES256(), key))
}

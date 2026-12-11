// Command principal derives a PAID principal and DNS alias from a PEM public key.
package main

import (
	"crypto/x509"
	"encoding/pem"
	"flag"
	"fmt"
	"io"
	"os"

	"github.com/atticplaygroup/paid-services/infrastructure/pkg/dpop"
	"github.com/atticplaygroup/paid-services/infrastructure/pkg/utils"
)

func main() {
	flag.Usage = func() {
		fmt.Fprintln(flag.CommandLine.Output(), "Usage: principal <certificate.pem|public-key.pem|->")
		fmt.Fprintln(flag.CommandLine.Output(), "Use - to read PEM from standard input.")
	}
	flag.Parse()
	if flag.NArg() != 1 {
		flag.Usage()
		os.Exit(2)
	}
	if err := printPrincipal(flag.Arg(0)); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func printPrincipal(path string) error {
	var data []byte
	var err error
	if path == "-" {
		data, err = io.ReadAll(os.Stdin)
	} else {
		data, err = os.ReadFile(path)
	}
	if err != nil {
		return err
	}
	publicKey, err := parsePublicKey(data)
	if err != nil {
		return err
	}
	thumbprint, err := dpop.ThumbprintBytes(publicKey)
	if err != nil {
		return err
	}
	principal, err := utils.PrincipalFromThumbprint(thumbprint)
	if err != nil {
		return err
	}
	// The multibase marker and 42 base32 characters cover the 48-bit header
	// and the first 162 bits of the thumbprint.
	const aliasChars = 43
	fullPrincipal := principal.String()
	_, err = fmt.Printf("principal=%s\nalias=%s\n", fullPrincipal, fullPrincipal[:aliasChars])
	return err
}

func parsePublicKey(data []byte) (any, error) {
	block, _ := pem.Decode(data)
	if block == nil {
		return nil, fmt.Errorf("expected a PEM certificate or public key")
	}
	switch block.Type {
	case "CERTIFICATE":
		cert, err := x509.ParseCertificate(block.Bytes)
		if err != nil {
			return nil, err
		}
		return cert.PublicKey, nil
	case "PUBLIC KEY":
		return x509.ParsePKIXPublicKey(block.Bytes)
	case "RSA PUBLIC KEY":
		return x509.ParsePKCS1PublicKey(block.Bytes)
	default:
		return nil, fmt.Errorf("unsupported PEM block %q: expected a certificate or public key", block.Type)
	}
}

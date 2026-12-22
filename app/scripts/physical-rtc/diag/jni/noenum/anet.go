// Android diagnostic builds inject the OS-selected cellular interface
// through rtcNet. Never enumerate the system's other adapters.
package anet

import "net"

func Interfaces() ([]net.Interface, error)                         { return nil, nil }
func InterfaceAddrsByInterface(*net.Interface) ([]net.Addr, error) { return nil, nil }

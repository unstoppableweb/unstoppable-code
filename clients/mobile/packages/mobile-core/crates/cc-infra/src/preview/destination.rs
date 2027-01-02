use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum AddressKind {
    Loopback,
    Unspecified,
    LinkLocal,
    Multicast,
    Broadcast,
    Private,
    Reserved,
    Ipv4Mapped,
    Public,
}

type V4Net = ([u8; 4], u32);

fn in_v4(ip: Ipv4Addr, network: [u8; 4], prefix: u32) -> bool {
    let mask = if prefix == 0 {
        0
    } else {
        u32::MAX << (32 - prefix)
    };
    (u32::from(ip) & mask) == (u32::from(Ipv4Addr::from(network)) & mask)
}

fn in_v6(ip: Ipv6Addr, network: Ipv6Addr, prefix: u32) -> bool {
    let mask = if prefix == 0 {
        0
    } else {
        u128::MAX << (128 - prefix)
    };
    (u128::from(ip) & mask) == (u128::from(network) & mask)
}

pub(crate) fn classify(ip: IpAddr) -> AddressKind {
    use AddressKind as K;
    match ip {
        IpAddr::V4(ip) => {
            let kinds: [(K, &[V4Net]); 7] = [
                (K::Loopback, &[([127, 0, 0, 0], 8)]),
                (K::Unspecified, &[([0, 0, 0, 0], 8)]),
                (K::LinkLocal, &[([169, 254, 0, 0], 16)]),
                (K::Multicast, &[([224, 0, 0, 0], 4)]),
                (K::Broadcast, &[([255, 255, 255, 255], 32)]),
                (
                    K::Private,
                    &[
                        ([10, 0, 0, 0], 8),
                        ([172, 16, 0, 0], 12),
                        ([192, 168, 0, 0], 16),
                        ([100, 64, 0, 0], 10),
                    ],
                ),
                (
                    K::Reserved,
                    &[
                        ([192, 0, 0, 0], 24),
                        ([198, 18, 0, 0], 15),
                        ([240, 0, 0, 0], 4),
                    ],
                ),
            ];
            kinds
                .iter()
                .find(|(_, nets)| nets.iter().any(|(n, p)| in_v4(ip, *n, *p)))
                .map_or(K::Public, |(kind, _)| *kind)
        }
        IpAddr::V6(ip) => {
            let net = |s: &str| s.parse::<Ipv6Addr>().unwrap_or(Ipv6Addr::UNSPECIFIED);
            if in_v6(ip, net("64:ff9b::"), 96) {
                let [.., a, b, c, d] = ip.octets();
                return match classify(IpAddr::V4(Ipv4Addr::new(a, b, c, d))) {
                    K::Public => K::Public,
                    _ => K::Reserved,
                };
            }
            if in_v6(ip, net("64:ff9b:1::"), 48) {
                return K::Reserved;
            }
            let kinds: [(K, Vec<(Ipv6Addr, u32)>); 8] = [
                (K::Ipv4Mapped, vec![(net("::ffff:0:0"), 96)]),
                (K::Loopback, vec![(Ipv6Addr::LOCALHOST, 128)]),
                (K::Unspecified, vec![(Ipv6Addr::UNSPECIFIED, 128)]),
                (
                    K::LinkLocal,
                    vec![(net("fe80::"), 10), (net("fd00:ec2::254"), 128)],
                ),
                (K::Multicast, vec![(net("ff00::"), 8)]),
                (K::Private, vec![(net("fc00::"), 7), (net("fec0::"), 10)]),
                (
                    K::Reserved,
                    vec![
                        (Ipv6Addr::UNSPECIFIED, 96),
                        (net("2001:db8::"), 32),
                        (net("100::"), 64),
                    ],
                ),
                (K::Public, vec![]),
            ];
            kinds
                .iter()
                .find(|(_, nets)| nets.iter().any(|(n, p)| in_v6(ip, *n, *p)))
                .map_or(K::Public, |(kind, _)| *kind)
        }
    }
}

pub(crate) fn literal(host: &str) -> Option<IpAddr> {
    let bare = host
        .strip_prefix('[')
        .and_then(|h| h.strip_suffix(']'))
        .unwrap_or(host);
    bare.parse().ok()
}

fn without_trailing_dots(name: &str) -> String {
    name.trim_end_matches('.').to_ascii_lowercase()
}

pub(crate) fn is_loopback_name(host: &str) -> bool {
    let name = without_trailing_dots(host);
    name == "localhost" || name.ends_with(".localhost")
}

pub(crate) fn loopback_host(host: &str) -> Option<String> {
    match literal(host) {
        Some(ip) => match (classify(ip), ip) {
            (AddressKind::Loopback, ip) => Some(ip.to_string()),
            (_, IpAddr::V4(v4)) if v4 == Ipv4Addr::UNSPECIFIED => Some("127.0.0.1".into()),
            (AddressKind::Unspecified, IpAddr::V6(_)) => Some("::1".into()),
            _ => None,
        },
        None => is_loopback_name(host).then(|| without_trailing_dots(host)),
    }
}

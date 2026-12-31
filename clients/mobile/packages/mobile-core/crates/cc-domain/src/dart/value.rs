use super::{date, number};

#[derive(Debug, Clone, PartialEq)]
pub enum Dv {
    Null,
    Bool(bool),
    Int(i64),
    Float(f64),
    Str(String),
    Bytes(Vec<u8>),
    Date(i64),
    List(Vec<Dv>),
    Map(DvMap),
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct DvMap(Vec<(String, Dv)>);

static NULL: Dv = Dv::Null;

impl DvMap {
    pub fn new() -> Self {
        Self(Vec::new())
    }
    pub fn insert(&mut self, key: String, value: Dv) {
        match self.0.iter_mut().find(|(k, _)| *k == key) {
            Some(entry) => entry.1 = value,
            None => self.0.push((key, value)),
        }
    }
    pub fn get(&self, key: &str) -> &Dv {
        self.0
            .iter()
            .find(|(k, _)| k == key)
            .map_or(&NULL, |(_, v)| v)
    }
    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }
    pub fn contains_key(&self, key: &str) -> bool {
        self.0.iter().any(|(k, _)| k == key)
    }
    pub fn len(&self) -> usize {
        self.0.len()
    }
    pub fn iter(&self) -> impl Iterator<Item = (&str, &Dv)> {
        self.0.iter().map(|(k, v)| (k.as_str(), v))
    }
}

static EMPTY: DvMap = DvMap(Vec::new());

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CastError;

impl Dv {
    pub fn object(&self) -> &DvMap {
        match self {
            Dv::Map(map) => map,
            _ => &EMPTY,
        }
    }
    pub fn get(&self, key: &str) -> &Dv {
        self.object().get(key)
    }
    pub fn is_null(&self) -> bool {
        matches!(self, Dv::Null)
    }
    pub fn is_map(&self) -> bool {
        matches!(self, Dv::Map(_))
    }
    pub fn is_list(&self) -> bool {
        matches!(self, Dv::List(_) | Dv::Bytes(_))
    }
    pub fn elements(&self) -> Option<Vec<&Dv>> {
        match self {
            Dv::List(items) => Some(items.iter().collect()),
            Dv::Bytes(bytes) => Some(bytes.iter().map(|_| &NULL).collect()),
            _ => None,
        }
    }
    pub fn as_str(&self) -> Option<&str> {
        match self {
            Dv::Str(s) => Some(s),
            _ => None,
        }
    }
    pub fn is_str(&self, text: &str) -> bool {
        self.as_str() == Some(text)
    }
    pub fn is_true(&self) -> bool {
        matches!(self, Dv::Bool(true))
    }
    pub fn cast_str(&self) -> Result<Option<&str>, CastError> {
        match self {
            Dv::Null => Ok(None),
            Dv::Str(s) => Ok(Some(s)),
            _ => Err(CastError),
        }
    }
    pub fn cast_required_str(&self) -> Result<&str, CastError> {
        self.cast_str()?.ok_or(CastError)
    }
    pub fn cast_bool(&self) -> Result<Option<bool>, CastError> {
        match self {
            Dv::Null => Ok(None),
            Dv::Bool(b) => Ok(Some(*b)),
            _ => Err(CastError),
        }
    }
    pub fn cast_num(&self) -> Result<Option<f64>, CastError> {
        match self {
            Dv::Null => Ok(None),
            Dv::Int(_) | Dv::Float(_) => Ok(self.num()),
            _ => Err(CastError),
        }
    }
    pub fn num(&self) -> Option<f64> {
        match self {
            #[allow(clippy::cast_precision_loss)]
            Dv::Int(n) => Some(*n as f64),
            Dv::Float(f) => Some(*f),
            _ => None,
        }
    }
    pub fn finite(&self) -> Option<f64> {
        self.num().filter(|n| n.is_finite())
    }
    pub fn loosely_equals(&self, other: &Dv) -> bool {
        match (self, other) {
            (Dv::Null, Dv::Null) => true,
            (Dv::Bool(a), Dv::Bool(b)) => a == b,
            (Dv::Str(a), Dv::Str(b)) => a == b,
            (Dv::Date(a), Dv::Date(b)) => a == b,
            (a, b) => match (a.num(), b.num()) {
                (Some(x), Some(y)) => x == y,
                _ => false,
            },
        }
    }
    pub fn dart_string(&self) -> String {
        match self {
            Dv::Null => "null".into(),
            Dv::Bool(b) => b.to_string(),
            Dv::Int(n) => n.to_string(),
            Dv::Float(f) => number::double_to_string(*f),
            Dv::Str(s) => s.clone(),
            Dv::Bytes(bytes) => format!(
                "[{}]",
                bytes
                    .iter()
                    .map(u8::to_string)
                    .collect::<Vec<_>>()
                    .join(", ")
            ),
            Dv::Date(ms) => date::date_to_string(*ms),
            Dv::List(items) => format!(
                "[{}]",
                items
                    .iter()
                    .map(Dv::dart_string)
                    .collect::<Vec<_>>()
                    .join(", ")
            ),
            Dv::Map(map) => format!(
                "{{{}}}",
                map.iter()
                    .map(|(k, v)| format!("{k}: {}", v.dart_string()))
                    .collect::<Vec<_>>()
                    .join(", ")
            ),
        }
    }
}

pub fn or<'a>(value: &'a Dv, fallback: &'a Dv) -> &'a Dv {
    if value.is_null() { fallback } else { value }
}

impl Dv {
    pub fn cast_map(&self) -> Result<&DvMap, CastError> {
        match self {
            Dv::Map(map) => Ok(map),
            _ => Err(CastError),
        }
    }
    pub fn maps(&self) -> Vec<&DvMap> {
        self.elements()
            .map(|items| items.into_iter().map(Dv::object).collect())
            .unwrap_or_default()
    }
}

pub fn parse_list<T, E: From<CastError>>(
    value: &Dv,
    parse: impl Fn(&Dv) -> Result<T, E>,
) -> Result<Vec<T>, E> {
    let items = value.elements().ok_or(CastError)?;
    Ok(items.into_iter().filter_map(|e| parse(e).ok()).collect())
}

export interface MemberProfileLink {
  label: string;
  url: string;
}

export interface MemberProfileHeader {
  id: string;
  name: string;
  email: string;
  image: string | null;
  role: 'OWNER' | 'ADMIN' | 'MEMBER';
  memberSinceIso: string;
  bio?: string | null;
  links?: ReadonlyArray<MemberProfileLink>;
}

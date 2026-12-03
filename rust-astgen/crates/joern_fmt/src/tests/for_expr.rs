use super::{
    check_for_into_iter_method_full_name, check_for_item_type_full_name,
    check_for_iterator_type_full_name, check_for_next_method_full_name,
};

#[test]
fn into_iterator_impl() {
    let code = r#"
//- minicore: iterators
struct S;
struct It;
impl Iterator for It {
    type Item = u8;
    fn next(&mut self) -> Option<u8> { loop {} }
}
impl IntoIterator for S {
    type Item = u8;
    type IntoIter = It;
    fn into_iter(self) -> It { It }
}
fn f(s: S) {
    $0for _ in s {}
}
"#;
    check_for_into_iter_method_full_name(
        code,
        Some("<ra_test_fixture::S as core::iter::traits::collect::IntoIterator>::into_iter"),
    );
    check_for_iterator_type_full_name(code, Some("ra_test_fixture::It"));
    check_for_next_method_full_name(
        code,
        Some("<ra_test_fixture::It as core::iter::traits::iterator::Iterator>::next"),
    );
    check_for_item_type_full_name(code, Some("u8"));
}

#[test]
fn tuple_pat_over_slice_ref() {
    let code = r#"
//- minicore: iterators
fn f(s: &[(u8,)]) {
    $0for (_,) in s {}
}
"#;
    check_for_into_iter_method_full_name(
        code,
        Some("<&[T] as core::iter::traits::collect::IntoIterator>::into_iter"),
    );
    check_for_iterator_type_full_name(code, Some("core::iter::traits::collect::Iter<'a, (u8,)>"));
    check_for_next_method_full_name(
        code,
        Some(
            "<core::iter::traits::collect::Iter<'a, T> as core::iter::traits::iterator::Iterator>::next",
        ),
    );
    check_for_item_type_full_name(code, Some("&(u8,)"));
}

#[test]
fn iterator() {
    let code = r#"
//- minicore: iterators
struct It;
impl Iterator for It {
    type Item = u8;
    fn next(&mut self) -> Option<u8> { loop {} }
}
fn f(it: It) {
    $0for _ in it {}
}
"#;
    // NB: It's impl<I: Iterator> IntoIterator for I { ... }.
    check_for_into_iter_method_full_name(
        code,
        Some("<I as core::iter::traits::collect::IntoIterator>::into_iter"),
    );
    check_for_iterator_type_full_name(code, Some("ra_test_fixture::It"));
    check_for_next_method_full_name(
        code,
        Some("<ra_test_fixture::It as core::iter::traits::iterator::Iterator>::next"),
    );
    check_for_item_type_full_name(code, Some("u8"));
}

#[test]
fn generic_into_iterator() {
    let code = r#"
//- minicore: iterators
fn f<T: IntoIterator>(t: T) {
    $0for _ in t {}
}
"#;
    check_for_into_iter_method_full_name(
        code,
        Some("core::iter::traits::collect::IntoIterator::into_iter"),
    );
    // TODO: fix full trait name.
    check_for_iterator_type_full_name(code, Some("<T as IntoIterator>::IntoIter"));
    check_for_next_method_full_name(code, Some("core::iter::traits::iterator::Iterator::next"));
    check_for_item_type_full_name(code, Some("<T as IntoIterator>::Item"));
}
